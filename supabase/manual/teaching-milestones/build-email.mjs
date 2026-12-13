// Prints a patch of the supplied current clever-action source to stdout.
// This does not deploy anything and never fetches production source itself.
import { readFileSync } from 'node:fs';
const readLocal=(name)=>readFileSync(new URL('./'+name,import.meta.url),'utf8');
export function withTeachingMilestoneEmail(source){
  if(source.includes('TEACHING_MILESTONE_EMAILS')) throw new Error('Source already contains the milestone email handler');
  const copy=JSON.parse(readLocal('email-copy.json'));
  function insert(pattern, replacement){
    if([...source.matchAll(new RegExp(pattern.source,pattern.flags.replaceAll('g','')+'g'))].length!==1){
      throw new Error('Unrecognized clever-action source. Review the patch manually; no output was written.');
    }
    source=source.replace(pattern,replacement);
  }
  insert(/(yourTime: "Times shown in your local timezone"),?/, (_,line)=>line+',\n'+copy.en);
  insert(/(yourTime: "الأوقات معروضة بتوقيتك المحلي"),?/, (_,line)=>line+',\n'+copy.ar);
  insert(/^function buildEmail\(/m, (line)=>readLocal('email-template.ts.inc')+line);
  insert(/^( +const notification = payload\.record;\r?\n)/m, (_,line)=>line+readLocal('email-route.ts.inc'));
  return source;
}
if(process.argv[1]&&new URL(import.meta.url).pathname===process.argv[1]){
  if(process.argv.length!==3) throw new Error('Usage: node build-email.mjs path/to/current-clever-action-index.ts');
  process.stdout.write(withTeachingMilestoneEmail(readFileSync(process.argv[2],'utf8')));
}
