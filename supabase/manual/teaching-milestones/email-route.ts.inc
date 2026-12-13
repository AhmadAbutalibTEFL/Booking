    if (notification?.kind === "teaching_review") {
      // A private in-app signal. Never mail it or look up a student.
      return Response.json({ success: true, skipped: "in_app_only" });
    }
    if (notification?.kind === "milestone_reached") {
      if (Deno.env.get("TEACHING_MILESTONE_EMAILS") !== "on") {
        return Response.json({ success: true, skipped: "milestone_email_off" });
      }
      if (!Number.isSafeInteger(notification.id) || notification.id <= 0) {
        return Response.json({ error: "Invalid notification ID" }, { status: 400 });
      }
      // Read the committed row, not recipient/details supplied by the webhook.
      const { data: saved, error: savedError } = await supabase.from("notifications")
        .select("user_id,data").eq("id", notification.id).eq("kind", "milestone_reached").maybeSingle();
      if (savedError) throw new Error("Could not check milestone notification");
      if (!saved) return Response.json({ success: true, skipped: "no_milestone" });
      const d = saved.data || {};
      if (![10,25,50,100].includes(d.milestone) || !Number.isFinite(d.hours) || d.hours < d.milestone) {
        return Response.json({ success: true, skipped: "invalid_milestone" });
      }
      const { data: tp, error: tpErr } = await supabase.from("profiles")
        .select("full_name,email,language,site_language,deleted_at").eq("id", saved.user_id).maybeSingle();
      if (tpErr) throw new Error("Could not check milestone recipient");
      if (!tp || tp.deleted_at || !isEmail(tp.email)) return Response.json({ success: true, skipped: "no_valid_email" });
      const { data: claimed, error: claimError } = await supabase.rpc("claim_teaching_milestone_email", { p_notification: notification.id });
      if (claimError) throw new Error("Could not claim milestone email");
      if (!claimed) return Response.json({ success: true, skipped: "already_claimed" });
      const mail = buildMilestoneEmail({ lang: (tp.site_language ?? tp.language) === "ar" ? "ar" : "en",
        name: tp.full_name || "Teacher", milestone: d.milestone, hours: d.hours });
      // Do not retry an uncertain provider response; that could send it twice.
      await sendBrevo(tp.email.trim(), tp.full_name || "Teacher", mail);
      return Response.json({ success: true, emails: [{ recipient: "teacher", status: "sent" }] });
    }
