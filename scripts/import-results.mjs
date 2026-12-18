// Importa in automatico i risultati ufficiali FIS (PDF) in Supabase.
// Uso: node scripts/import-results.mjs [index.html]   (variabili: SUPABASE_URL, SUPABASE_KEY, FORCE_DAYS)
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const BROWSER={'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36','Accept':'application/pdf,text/html,*/*;q=0.8','Accept-Language':'en-US,en;q=0.9','Referer':'https://www.fis-ski.com/'};
const PTS_N=30;
const DISC_WORDS=[[/super[\s-]*g/i,'SG'],[/giant\s+slalom/i,'GS'],[/downhill/i,'DH'],[/slalom/i,'SL']];
const MONTHS=['january','february','march','april','may','june','july','august','september','october','november','december'];

const slug=n=>n.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'');
const norm=t=>t.toLowerCase().replace(/ø/g,'o').replace(/æ/g,'ae').replace(/ß/g,'ss').replace(/đ/g,'d').replace(/ł/g,'l').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z\s-]/g,' ').split(/[\s-]+/).filter(Boolean).map(x=>x.replace(/([aou])e/g,'$1'));

export function loadGame(html){
  const cal=html.match(/const CAL=`([\s\S]*?)`/)[1];
  const raw=html.match(/const RAW=\{M:`([\s\S]*?)`,\s*F:`([\s\S]*?)`\}/);
  const closed=html.match(/const CLOSED_BEFORE='([\d-]+)'/)[1];
  const ath=[];
  [['M',raw[1]],['F',raw[2]]].forEach(([g,txt])=>txt.split('\n').forEach(l=>{if(!l.trim())return;const [n,c,d,p]=l.split('|');ath.push({id:slug(n),n,c,g,d,p:+p})}));
  const races=cal.split('\n').filter(l=>l.trim()).map(l=>{const [date,g,d,name,fl]=l.split('|');
    return{id:g.toLowerCase()+'-'+date.replace(/-/g,'')+'-'+d.toLowerCase(),date,g,d,name,cancelled:fl==='x',w:fl==='w',base:true}});
  return{ath,races,closed};
}

export function matchAth(ath,name,g){
  const t=new Set(norm(name));if(t.size<2)return '';
  let best='';
  for(const a of ath){if(a.g!==g)continue;
    const u=norm(a.n),k=u.filter(x=>t.has(x)).length;
    if(k===u.length&&k===t.size)return a.id;
    if(k>=2&&(k===u.length||k===t.size)&&!best)best=a.id;
  }
  return best;
}

export function parsePdfText(txt){
  const head=txt.split('\n').slice(0,40).join('\n');
  let g=/women|ladies/i.test(head)?'F':/\bmen/i.test(head)?'M':'';
  let d='';for(const [re,k] of DISC_WORDS)if(re.test(head)){d=k;break}
  let date='';
  let m=head.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})/);
  if(m){const mo=MONTHS.findIndex(x=>x.startsWith(m[2].toLowerCase().slice(0,3)));if(mo>=0)date=`${m[3]}-${String(mo+1).padStart(2,'0')}-${String(m[1]).padStart(2,'0')}`}
  if(!date){m=head.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{4})/);if(m)date=`${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`}
  const rows=[];
  for(const line of txt.split('\n')){
    const r=line.match(/^\s*(\d{1,3})\s+(\d{1,3})\s+(\d{4,7})\s+(\S.*)$/);
    if(!r)continue;
    const rest=r[4].trim();
    if(!/\b[A-Z]{3}\b/.test(rest)||!/\d:\d\d|\d\.\d\d/.test(rest))continue;      // deve avere nazione e tempo
    const parts=rest.split(/\s{2,}/);
    let name,nat='';
    if(parts.length>1){
      name=parts[0].replace(/\s+\d{4}$/,'');
      nat=(parts.slice(1).find(x=>/^[A-Z]{3}$/.test(x))||'');
      if(!nat){const all=parts.slice(1).join(' ').match(/\b[A-Z]{3}\b/g);if(all)nat=all[all.length-1]}
    }
    if(!name){
      const m=rest.match(/^(.*?)\s+(?:\d{4}\s+)?(?:.*?\s)?([A-Z]{3})\s+\d/);
      if(!m)continue;
      name=m[1].replace(/\s+\d{4}$/,'');nat=m[2];
    }
    rows.push({rank:+r[1],bib:+r[2],code:r[3],name:name.trim(),nat});
  }
  return{g,d,date,rows};
}

// "KRIECHMAYR Vincent" -> "Vincent KRIECHMAYR" (l'ordine non conta per il confronto a token)
export function buildOrder(game,parsed){
  const order=[],unm=[];
  const top=parsed.rows.slice().sort((a,b)=>a.rank-b.rank).slice(0,PTS_N);
  for(const r of top){const id=matchAth(game.ath,r.name,parsed.g);order.push(id);if(!id)unm.push(r.name)}
  while(order.length<PTS_N)order.push('');
  return{order,unm};
}

async function main(){
  const file=process.argv[2]||'index.html';
  const {SUPABASE_URL,SUPABASE_KEY}=process.env;
  if(!SUPABASE_URL||!SUPABASE_KEY)throw new Error('Mancano SUPABASE_URL o SUPABASE_KEY');
  const game=loadGame(fs.readFileSync(file,'utf8'));
  const base=SUPABASE_URL.replace(/\/+$/,'')+'/rest/v1/kv';
  const hdr={apikey:SUPABASE_KEY,'Content-Type':'application/json'};
  if(/^eyJ/.test(SUPABASE_KEY))hdr.Authorization='Bearer '+SUPABASE_KEY;
  const list=async col=>{const r=await fetch(base+'?select=path,data&path=like.'+encodeURIComponent(col+'/*'),{headers:hdr});if(!r.ok)throw new Error('lettura '+col+' '+r.status);return(await r.json()).map(x=>({id:x.path.slice(col.length+1),data:x.data}))};
  const put=async(p,data)=>{const r=await fetch(base,{method:'POST',headers:{...hdr,Prefer:'resolution=merge-duplicates'},body:JSON.stringify({path:p,data,updated_at:new Date().toISOString()})});if(!r.ok)throw new Error('scrittura '+p+' '+r.status)};

  const rraw=Object.fromEntries((await list('races')).map(x=>[x.id,x.data]));
  const custom=(await list('athletes')).filter(x=>x.data.custom).map(x=>({id:x.id,n:x.data.n,c:x.data.c,g:x.data.g,d:x.data.d,p:+x.data.p}));
  game.ath.push(...custom);

  const map=new Map(game.races.map(r=>[r.id,{...r}]));
  Object.entries(rraw).forEach(([id,o])=>{if(map.has(id))Object.assign(map.get(id),o);else map.set(id,{id,...o})});
  const now=new Date(),isoD=d=>d.toISOString().slice(0,10);
  const days=+process.env.FORCE_DAYS||10;
  const from=isoD(new Date(now.getTime()-days*864e5)),to=isoD(now);
  const pending=[...map.values()].filter(r=>!r.deleted&&!r.cancelled&&!r.order&&!r.w&&r.date>=game.closed&&r.date>=from&&r.date<=to&&r.g&&r.d);
  console.log('Gare in attesa di risultati:',pending.map(r=>r.id).join(', ')||'nessuna');
  if(!pending.length)return;

  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'fis-'));
  const codices=[];for(let i=1;i<=250;i++)codices.push(String(i).padStart(4,'0'));for(let i=5001;i<=5200;i++)codices.push(String(i));
  // Prova di raggiungibilita: un PDF FIS noto della stagione scorsa (Beaver Creek SG, dic 2025)
  for(const host of ['www.fis-ski.com/DB','medias2.fis-ski.com']){
    try{const r=await fetch(`https://${host}/pdf/2026/AL/0020/2026AL0020RLR0.pdf`,{headers:BROWSER});console.log('Prova',host,'->',r.status)}
    catch(e){console.log('Prova',host,'-> errore',e.message)}
  }
  let reachable=false;
  for(const host of ['www.fis-ski.com/DB','medias2.fis-ski.com']){
    try{const r=await fetch(`https://${host}/pdf/2026/AL/0020/2026AL0020RLR0.pdf`,{headers:BROWSER});if(r.status===200)reachable=true}catch(e){}
  }
  if(!reachable){console.log('Il sito FIS non risponde ai server di GitHub (probabile blocco o guasto temporaneo). Nessuna ricerca eseguita, riprovo al prossimo giro.');return}
  const years=[2027,2026];
  const urls=[];for(const y of years)for(const c of codices)urls.push({y,c,url:`https://www.fis-ski.com/DB/pdf/${y}/AL/${c}/${y}AL${c}RLR0.pdf`});
  const found=[];let idx=0;const stat={};
  async function worker(){
    while(idx<urls.length){const u=urls[idx++];
      try{const r=await fetch(u.url,{headers:BROWSER});
        stat[r.status]=(stat[r.status]||0)+1;
        if(r.status!==200)continue;
        const buf=Buffer.from(await r.arrayBuffer());if(buf.slice(0,4).toString()!=='%PDF')continue;
        const f=path.join(tmp,`${u.y}-${u.c}.pdf`);fs.writeFileSync(f,buf);
        const txt=execFileSync('pdftotext',['-layout',f,'-'],{encoding:'utf8',maxBuffer:1<<26});
        found.push({...u,parsed:parsePdfText(txt)});
      }catch(e){console.log('errore',u.url,e.message)}
    }
  }
  await Promise.all(Array.from({length:12},worker));
  console.log('Risposte HTTP:',JSON.stringify(stat));
  console.log('PDF trovati:',found.length);
  let saved=0;
  for(const f of found){
    const p=f.parsed;
    console.log(`  ${f.y}/${f.c}: ${p.g||'?'} ${p.d||'?'} ${p.date||'?'} righe ${p.rows.length}`);
    if(p.date&&p.date<'2026-10-01')continue;
    const race=pending.find(r=>r.g===p.g&&r.d===p.d&&r.date===p.date);
    if(!race||p.rows.length<10)continue;
    const {order,unm}=buildOrder(game,p);
    await put('races/'+race.id,{...(rraw[race.id]||{}),order,auto:true,unm:unm.slice(0,30)});
    console.log('  -> salvata',race.id,'non riconosciuti:',unm.length);saved++;
  }
  console.log('Gare salvate:',saved);
}
if(import.meta.url===`file://${process.argv[1]}`)main().catch(e=>{console.error(e);process.exit(1)});
