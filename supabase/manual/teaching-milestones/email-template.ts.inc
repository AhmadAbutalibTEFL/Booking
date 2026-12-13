function buildMilestoneEmail(c) {
  const L = c.lang === "ar" ? STR.ar : STR.en;
  const rtl = c.lang === "ar";
  const dir = rtl ? "rtl" : "ltr";
  const align = rtl ? "right" : "left";
  const subject = L.msSubject;
  const html = `<!DOCTYPE html>
<html lang="${rtl ? "ar" : "en"}" dir="${dir}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:${BRAND.pageBg};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.pageBg};padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:${BRAND.card};border-radius:${BRAND.radius};overflow:hidden;">
        <tr><td bgcolor="${BRAND.primary}" style="background:${BRAND.primary};background-image:${BRAND.gradient};padding:28px 24px;text-align:center;border-radius:${BRAND.radius} ${BRAND.radius} 0 0;">
          <div style="font-family:${BRAND.font};font-size:22px;font-weight:800;color:#FFFFFF;">BookMyClass</div>
        </td></tr>
        <tr><td style="padding:28px 24px 8px 24px;font-family:${BRAND.font};color:${BRAND.text};text-align:${align};">
          <div style="font-size:13px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.primary};">${esc(L.msHeading)}</div>
          <div style="font-size:20px;font-weight:700;color:${BRAND.text};margin:6px 0 12px 0;">${esc(L.hello(c.name))}</div>
          <div style="font-size:15px;line-height:1.6;">${esc(L.msIntro(c.milestone, c.hours))}</div>
          <div style="font-size:13px;color:${BRAND.muted};margin:14px 0 0;">${esc(L.msNote)}</div>
          <div style="text-align:center;margin:24px 0 8px;">
            <a href="${esc(SITE_URL)}" target="_blank" style="display:inline-block;padding:14px 32px;font-family:${BRAND.font};font-size:16px;font-weight:700;color:#FFFFFF;background:${BRAND.primary};text-decoration:none;border-radius:999px;">${esc(L.msCta)}</a>
          </div>
        </td></tr>
        <tr><td style="padding:16px 24px 24px 24px;font-family:${BRAND.font};font-size:12px;color:${BRAND.muted};text-align:center;border-top:1px solid ${BRAND.border};">
          ${esc(L.footer)}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  const text = [ L.hello(c.name), "", L.msIntro(c.milestone, c.hours), L.msNote, "", SITE_URL, "", L.footer ].join("\n");
  return { subject, html, text };
}
