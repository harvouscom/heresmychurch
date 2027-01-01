import { registerAttendanceCalibrationRoutes } from "./attendance-calibration.ts";
import { registerChurchPortalRoutes } from "./church-portal.ts";
import { registerEmailConfirmationRoutes } from "./email-confirmation.ts";
import { Hono } from "npm:hono";
import { cors } from "npm:hono/cors";
import * as kv from "./kv.ts";
import { recordChurchAudit, queryAuditRecent, queryAuditByState, queryAuditByChurch, queryAuditChangesSince, type AuditActorOpts } from "./audit.ts";
import { getD1 } from "./bindings.ts";
import { registerModeration, enqueueModeration, runModerationItem, recordPersonDecision, getModerationConfig, setModerationConfig, undoDecision, latestDecisions, recentDecisions, shadowAgreement, ALL_FIELDS as MODERATION_FIELDS } from "./moderation/runner.ts";
import { spamReason } from "./moderation/policy.ts";
import { claimState, decorateClaims, ownerActorKey, ownerReviewMs, queueOwnerDigest, transferClaim, writeClaim } from "./church-ownership.ts";
import { verifyAccessJwt, trustedReviewer, sameSecret, type Reviewer } from "./reviewer-auth.ts";
import { POP } from "./state-populations.ts";
import {
  countyPopulation,
  findCountyFips,
  loadCountyEntriesForState,
} from "./county-aggregate.ts";
import {
  type GoogleEnrichment,
  churchMissingEnrichableFields,
  emptyCounters,
  enrichOneChurch,
  googleEnrichmentKey,
  mergeGoogleEnrichmentsIntoChurches,
} from "./google-places-enrichment.ts";

import { INTL_REGIONS } from "./regions-intl.ts";
import { normalizeServiceTimes, parseServiceTimesToSlots, type ServiceTimeSlot } from "./service-times.ts";
import { findLikelyDuplicates } from "../../../shared/church-match.ts";
import { ALWAYS_HELD_FIELDS, LOOKUP_MODERATED_FIELDS, isHeldVote, liveVotes, normalizePhone, isBlankContributionValue } from "./contrib-rules.ts";
import {
  regionCountry,
  churchesKey,
  getChurches,
  setChurches,
  delChurches,
  getSidx,
  getSidxCached,
  getSidxMany,
  getChurchesCached,
  setSidx,
  delSidx,
  getPending,
  setPending,
  getCount,
  setCount,
  deleteCount,
  listPopulated,
  getReviewStatsState,
  setReviewStatsState,
  reviewStatsStateKey,
  isValidRegion,
  regionFromChurchId,
  parseMetaCountKey,
} from "./church-keys.ts";
import { normalizeSearchText, searchTable, setSearchTableReady, syncSearchRegion } from "./search-table.ts";
import { queryMonthlyRows, upsertMonthlyRows } from "./monthly.ts";
import { checkChurchEvidence, reviewAiAvailable } from "./review-evidence.ts";
import { dispatchPublications, hasPublicationQueue, requestPublications, publicationHealth, validPublicationTarget, releasePublication } from "./publication.ts";
import { indexedReviewView, refreshReviewIndex, reviewIndexCurrent } from "./review-index.ts";
import { usesD1 } from "./kv-backend.ts";
import { EditConflictError, snapshotOf, proposalVersion, currentReviewValue } from "./edit-versions.ts";
import { registerMigrateRoutes } from "./admin-migrate.ts";
import { r2Enabled, r2PutJson } from "./r2.ts";
import { env, renderOgImage, waitUntil } from "./runtime.ts";

// ── State data ──
interface SI{a:string;n:string;la:number;lo:number;}
const S:[string,string,number,number][]=[["AL","Alabama",32.81,-86.79],["AK","Alaska",61.37,-152.4],["AZ","Arizona",33.73,-111.43],["AR","Arkansas",34.97,-92.37],["CA","California",36.12,-119.68],["CO","Colorado",39.06,-105.31],["CT","Connecticut",41.6,-72.76],["DE","Delaware",39.32,-75.51],["FL","Florida",27.77,-81.69],["GA","Georgia",33.04,-83.64],["HI","Hawaii",21.09,-157.5],["ID","Idaho",44.24,-114.48],["IL","Illinois",40.35,-88.99],["IN","Indiana",39.85,-86.26],["IA","Iowa",42.01,-93.21],["KS","Kansas",38.53,-96.73],["KY","Kentucky",37.67,-84.67],["LA","Louisiana",31.17,-91.87],["ME","Maine",44.69,-69.38],["MD","Maryland",39.06,-76.8],["MA","Massachusetts",42.23,-71.53],["MI","Michigan",43.33,-84.54],["MN","Minnesota",45.69,-93.9],["MS","Mississippi",32.74,-89.68],["MO","Missouri",38.46,-92.29],["MT","Montana",46.92,-110.45],["NE","Nebraska",41.13,-98.27],["NV","Nevada",38.31,-117.06],["NH","New Hampshire",43.45,-71.56],["NJ","New Jersey",40.3,-74.52],["NM","New Mexico",34.84,-106.25],["NY","New York",42.17,-74.95],["NC","North Carolina",35.63,-79.81],["ND","North Dakota",47.53,-99.78],["OH","Ohio",40.39,-82.76],["OK","Oklahoma",35.57,-96.93],["OR","Oregon",44.57,-122.07],["PA","Pennsylvania",40.59,-77.21],["RI","Rhode Island",41.68,-71.51],["SC","South Carolina",33.86,-80.95],["SD","South Dakota",44.3,-99.44],["TN","Tennessee",35.75,-86.69],["TX","Texas",31.05,-97.56],["UT","Utah",40.15,-111.86],["VT","Vermont",44.05,-72.71],["VA","Virginia",37.77,-78.17],["WA","Washington",47.4,-121.49],["WV","West Virginia",38.49,-80.95],["WI","Wisconsin",44.27,-89.62],["WY","Wyoming",42.76,-107.3]];
const US:SI[]=S.map(([a,n,la,lo])=>({a,n,la,lo}));
// Regions outside the US come from the generated INTL_REGIONS table. Keeping one
// lookup means every caller — populate, the cell walker, the read routes — gains
// non-US support at once, rather than each growing its own special case.
function gS(a:string):SI|undefined{
  const k=a.toUpperCase();
  const us=US.find(s=>s.a===k);
  if(us)return us;
  const r=INTL_REGIONS[k];
  return r?{a:r.a,n:r.n,la:r.la,lo:r.lo}:undefined;
}
/** Overpass area code for a region: US states are US-XX, others carry their own. */
function regionIso(a:string):string{
  const k=a.toUpperCase();
  return INTL_REGIONS[k]?.iso??`US-${k}`;
}
/** Bounding box, from the US table or the generated international one. */
function regionBounds(a:string):[number,number,number,number]|undefined{
  const k=a.toUpperCase();
  return B[k]??(INTL_REGIONS[k]?.b as [number,number,number,number]|undefined);
}

// ── Geographic data ──
const B:Record<string,[number,number,number,number]>={AL:[30.22,-88.47,35.01,-84.89],AK:[51.21,-179.15,71.39,-129.98],AZ:[31.33,-114.81,37,-109.04],AR:[33,-94.62,36.5,-89.64],CA:[32.53,-124.41,42.01,-114.13],CO:[36.99,-109.06,41,-102.04],CT:[40.95,-73.73,42.05,-71.79],DE:[38.45,-75.79,39.84,-75.05],FL:[24.4,-87.63,31,-79.97],GA:[30.36,-85.61,35,-80.84],HI:[18.91,-160.24,22.24,-154.81],ID:[42,-117.24,49,-111.04],IL:[36.97,-91.51,42.51,-87.02],IN:[37.77,-88.1,41.76,-84.78],IA:[40.38,-96.64,43.5,-90.14],KS:[36.99,-102.05,40,-94.59],KY:[36.5,-89.57,39.15,-81.96],LA:[28.93,-94.04,33.02,-88.82],ME:[42.98,-71.08,47.46,-66.95],MD:[37.91,-79.49,39.72,-75.05],MA:[41.24,-73.5,42.89,-69.93],MI:[41.7,-90.42,48.31,-82.12],MN:[43.5,-97.24,49.38,-89.49],MS:[30.17,-91.66,34.99,-88.1],MO:[35.99,-95.77,40.61,-89.1],MT:[44.36,-116.05,49,-104.04],NE:[39.99,-104.05,43,-95.31],NV:[35,-120.01,42,-114.04],NH:[42.7,-72.56,45.31,-70.7],NJ:[38.93,-75.56,41.36,-73.89],NM:[31.33,-109.05,37,-103],NY:[40.5,-79.76,45.02,-71.86],NC:[33.84,-84.32,36.59,-75.46],ND:[45.94,-104.05,49,-96.55],OH:[38.4,-84.82,42.33,-80.52],OK:[33.62,-103,37,-94.43],OR:[41.99,-124.57,46.29,-116.46],PA:[39.72,-80.52,42.27,-74.69],RI:[41.15,-71.86,42.02,-71.12],SC:[32.03,-83.35,35.22,-78.54],SD:[42.48,-104.06,45.95,-96.44],TN:[34.98,-90.31,36.68,-81.65],TX:[25.84,-106.65,36.5,-93.51],UT:[36.99,-114.05,42,-109.04],VT:[42.73,-73.44,45.02,-71.46],VA:[36.54,-83.68,39.47,-75.24],WA:[45.54,-124.85,49,-116.92],WV:[37.2,-82.64,40.64,-77.72],WI:[42.49,-92.89,47.08,-86.25],WY:[40.99,-111.06,45.01,-104.05],DC:[38.79,-77.12,38.99,-76.91]};
// States that use 4-quadrant Overpass queries to avoid single-query 2000 truncation

// ── Denomination matching (lazy regex compilation) ──
type DR=[string,string[]?,string?,string[]?];
const RULES:DR[]=[
["Catholic",["catholic","roman_catholic"]],
["Catholic",,"\\b(parroquia|catedral|nuestra|virgen|sagrado|iglesia cat)\\b",["baptist","pentecostal","lutheran"]],
["Catholic",,"\\b(parish|basilica|sacred heart|immaculate|our lady|blessed sacrament|holy (family|cross|spirit|trinity|rosary|name|redeemer))\\b",["lutheran","episcopal","orthodox","baptist","methodist","presbyterian","anglican"]],
["Catholic",,"\\bst\\. (patrick|joseph|mary|anne|anthony|michael|peter|paul|john|james|francis|theresa|catherine|augustine|thomas|elizabeth|jude)\\b",["lutheran","episcopal","orthodox","baptist","methodist","presbyterian","anglican","latter"]],
["Catholic",,"\\b(maronite|melkite|chaldean|byzantine catholic|latin mass|tridentine)\\b"],
["Baptist",["baptist","sbc","southern baptist"]],
["Methodist",["methodist","united_methodist","african methodist","wesleyan"]],
["Methodist",,"\\b(ame|umc)\\b"],
["Lutheran",["lutheran","lcms","elca","wels","missouri synod"]],
["Presbyterian",["presbyterian","pcusa"]],
["Episcopal",["episcopal","acna"]],
["Anglican",["anglican","church of england","church of ireland"]],
["Church of Scotland",["church of scotland","church_of_scotland"]],
["United Church of Canada",["united church of canada","united_church_of_canada","ucc"]],
["Pentecostal",["pentecostal","foursquare"]],
["Pentecostal",["apostolic"],,"latter"],
["Pentecostal",,"\\b(church of god of prophecy|full gospel|holiness church|iglesia pentecostal|deliverance (church|temple|center)|united pentecostal)\\b"],
["Assemblies of God",["assemblies of god","assembly of god","assemblies_of_god","assembly_of_god"]],
["Church of Christ",,"\\bchurch(es)? of christ\\b",["united church of christ","latter"]],
["Congregational",["united church of christ","congregational"]],
["Church of God",["church of god"],,"latter,prophecy".split(",")],
["Church of God",["cogic","church of god in christ"]],
["Latter-day Saints",["latter","mormon","lds","church of jesus christ"]],
["Seventh-day Adventist",["seventh","adventist","sda"]],
["Jehovah's Witnesses",["jehovah","kingdom hall"]],
["Orthodox",["orthodox"]],
["Non-denominational",["nondenominational","non-denominational","non_denominational","calvary chapel","vineyard"]],
["Non-denominational",,"\\b(bible church|bible fellowship|worship center|faith (center|church)|grace (church|bible)|harvest church|city church|rock church|cornerstone|new life church|victory church|journey church|mosaic church|bridge church|summit church)\\b"],
["Non-denominational",,"\\b(iglesia cristiana|centro cristiano|ministerio cristiano|casa de (oraci|dios|fe))\\b",["adventist","baptist","catolica"]],
["Non-denominational",,"\\bcommunity church\\b",["methodist","lutheran","baptist","presbyterian","reformed"]],
["Evangelical",["evangelical","efca","evangelical free"],,"lutheran"],
["Nazarene",["nazarene"]],
["Quaker",["quaker","friends meeting"]],
["Mennonite",["mennonite","church of the brethren"]],
["Amish",["amish"]],
["Reformed",["reformed","christian reformed"],,"latter"],
["Unitarian",["unitarian","universalist"]],
["Christian Science",["christian science","scientist"]],
["Salvation Army",["salvation army"]],
["Disciples of Christ",["disciples of christ"]],
["Covenant",["covenant"],,"ark of,old covenant"],
["Non-denominational",,"\\b(iglesia|templo|ministerio)\\b",["catholic","catolica"]],
["Non-denominational",,"\\bchapel\\b",["catholic","methodist","lutheran","baptist","episcopal","presbyterian","orthodox"]],
];

// Lazy-compile regexes on first use to reduce cold-start time
let _compiled:({r:string;i?:string[];x?:string[];_re:RegExp|null})[]=[];
function getCompiled(){
  if(_compiled.length)return _compiled;
  _compiled=RULES.map(([r,i,re,x])=>({r,i,x:x?(typeof x==="string"?x.split(","):x):undefined,_re:re?new RegExp(re,"i"):null}));
  return _compiled;
}

function matchD(text:string):string|null{
  const l=text.toLowerCase().replace(/[''ʼ]/g,"'").replace(/[‐–—]/g,"-");
  for(const{r,i,x,_re}of getCompiled()){
    if(x&&x.some(e=>l.includes(e)))continue;
    if(i&&i.some(inc=>l.includes(inc))){if(_re){if(_re.test(l))return r;}else return r;continue;}
    if(_re&&!i&&_re.test(l))return r;
  }
  return null;
}
function normD(tags:Record<string,string>):string{
  if(tags.denomination){const m=matchD(tags.denomination);if(m)return m;const c=tags.denomination.replace(/_/g," ").replace(/\b\w/g,l=>l.toUpperCase()).substring(0,40);if(c&&c!=="Unknown"&&c!=="Other")return c;}
  for(const k of["operator","network"]){if(tags[k]){const m=matchD(tags[k]);if(m)return m;}}
  if(tags.brand){const m=matchD(tags.brand);if(m)return m;}
  const name=tags.name||tags["name:en"]||"";if(name){const m=matchD(name);if(m)return m;}
  for(const k of["description","note","official_name","alt_name","website"]){if(tags[k]){const m=matchD(tags[k]);if(m)return m;}}
  return"Unknown";
}

const DMED:Record<string,number>={"Catholic":800,"Baptist":85,"Methodist":70,"Lutheran":75,"Presbyterian":75,"Episcopal":60,"Pentecostal":75,"Assemblies of God":100,"Non-denominational":120,"Latter-day Saints":180,"Church of Christ":65,"Church of God":70,"Orthodox":60,"Seventh-day Adventist":55,"Evangelical":100,"Jehovah's Witnesses":70,"Nazarene":65,"Congregational":55,"Mennonite":55,"Amish":80,"Reformed":75,"Salvation Army":35,"Christian Science":25,"Unitarian":50,"Quaker":25,"Covenant":80,"Disciples of Christ":70};
const ARDA:Record<string,number>={"Catholic":849,"Baptist":119,"Methodist":54,"Lutheran":66,"Presbyterian":59,"Episcopal":54,"Pentecostal":79,"Assemblies of God":106,"Non-denominational":143,"Latter-day Saints":173,"Church of Christ":66,"Church of God":70,"Orthodox":60,"Seventh-day Adventist":75,"Evangelical":84,"Jehovah's Witnesses":62,"Nazarene":52,"Congregational":36,"Mennonite":66,"Amish":88,"Reformed":63,"Salvation Army":30,"Christian Science":21,"Unitarian":44,"Quaker":22,"Covenant":75,"Disciples of Christ":36};

// ── Blocked denominations (fully excluded) ──
const BLOCKED_DENOMINATIONS_CANONICAL=new Set<string>([
  "Latter-day Saints",
  "Jehovah's Witnesses",
  "Unitarian",
  "Christian Science",
]);

const BLOCKED_DENOMINATION_KEYWORDS=[
  "latter-day saints",
  "latter day saints",
  "church of jesus christ of latter-day saints",
  "lds",
  "mormon",
  "mormons",
  "jehovah's witnesses",
  "jehovahs witnesses",
  "unitarian",
  "unitarian universalist",
  "universalist unitarian",
  "christian science",
  "church of christ, scientist",
];

function isBlockedDenomination(denomination:string|undefined|null):boolean{
  if(!denomination)return false;
  const v=denomination.trim();
  if(!v)return false;
  if(BLOCKED_DENOMINATIONS_CANONICAL.has(v))return true;
  const l=v.toLowerCase();
  return BLOCKED_DENOMINATION_KEYWORDS.some(k=>l.includes(k));
}
const NATIONAL_AVG_POP=Object.values(POP).reduce((a:number,b:number)=>a+b,0)/Object.keys(POP).length;
function applyStateScaling(ch:any[],st:string):void{
  const statePop=POP[st]||NATIONAL_AVG_POP;
  const factor=Math.min(1.2,Math.pow(statePop/NATIONAL_AVG_POP,0.12));
  for(const c of ch){c.attendance=Math.max(10,Math.min(Math.round((c.attendance||10)*factor),25000));}
}

function refARDA(d:string,est:number):number{
  const a=ARDA[d];if(!a)return est;
  const b=Math.round(est*0.7+a*0.3);
  const floor=Math.min(est,Math.round(a*0.85));
  return Math.max(10,Math.min(Math.max(b,floor),Math.round(est*2)));
}
function enrichARDA(ch:any[]):number{let n=0;for(const c of ch){const o=c.attendance;c.attendance=refARDA(c.denomination,o);if(c.attendance!==o)n++;}return n;}

// ── Building area from OSM polygon geometry ──
function calcAreaSqft(geom:{lat:number,lon:number}[]):number{
  if(!geom||geom.length<3)return 0;
  const toRad=Math.PI/180;
  const midLat=geom.reduce((s,p)=>s+p.lat,0)/geom.length;
  const cosLat=Math.cos(midLat*toRad);
  const mPerDegLat=111320,mPerDegLon=111320*cosLat;
  let area=0;
  for(let i=0;i<geom.length;i++){
    const j=(i+1)%geom.length;
    const xi=geom[i].lon*mPerDegLon,yi=geom[i].lat*mPerDegLat;
    const xj=geom[j].lon*mPerDegLon,yj=geom[j].lat*mPerDegLat;
    area+=xi*yj-xj*yi;
  }
  const sqft=Math.abs(area/2)*10.764;
  // 200 sqft (~18 m²) keeps small village chapels common in the UK/IE;
  // the old 500 sqft floor discarded them.
  return(sqft>=200&&sqft<=200000)?sqft:0;
}
function getElArea(el:any):number{
  if(el.type==="way"&&Array.isArray(el.geometry))return calcAreaSqft(el.geometry);
  if(el.type==="relation"&&Array.isArray(el.members)){
    let total=0;
    for(const m of el.members){if(m.role==="outer"&&Array.isArray(m.geometry))total+=calcAreaSqft(m.geometry);}
    return(total>=200&&total<=200000)?total:0;
  }
  return 0;
}

/** Ruined / disused / abandoned places of worship — common in UK/IE OSM. */
function isInactiveChurch(t:Record<string,string>):boolean{
  if(!t)return false;
  if(t.building==="ruins"||t.historic==="ruins"||t.historic==="church"&&t.disused==="yes")return true;
  if(t.abandoned==="yes"||t.disused==="yes"||t["disused:amenity"]||t["abandoned:amenity"])return true;
  if(t["was:amenity"]==="place_of_worship"||t["disused:religion"]||t["abandoned:religion"])return true;
  if(/^was:|^disused:|^abandoned:/.test(Object.keys(t).join(" "))){
    // Any disused:*/abandoned:*/was:* amenity tag marking a former church
    for(const k of Object.keys(t)){
      if(/^(disused|abandoned|was):/.test(k)&&(t[k]==="place_of_worship"||k.includes("amenity")||k.includes("religion")))return true;
    }
  }
  return false;
}

// ── Attendance estimation ──
function seed(s:string):number{let h=0;for(let i=0;i<s.length;i++){h=((h<<5)-h)+s.charCodeAt(i);h|=0;}return(Math.abs(h)%10000)/10000;}
function svcC(t:Record<string,string>):number{const s=t.service_times||t["service_times:sunday"]||"";return s?s.split(/[,;]/).filter((x:string)=>/\d{1,2}:\d{2}/.test(x)).length:0;}

function estA(tags:Record<string,string>,oid:string|number,eT?:string):number{
  for(const k of["capacity","seats","capacity:persons"]){if(tags[k]){const v=parseInt(tags[k]);if(!isNaN(v)&&v>0)return Math.max(10,Math.min(Math.round(v*0.6*Math.max(1,svcC(tags)*0.7)),15000));}}
  const d=normD(tags),nm=(tags.name||"").toLowerCase();
  const baseDmed=DMED[d]??65,baseArda=(ARDA[d]??0)*0.7;
  let est=(d in DMED||d in ARDA)?Math.max(baseDmed,baseArda):90;
  let m=1.0;
  if(nm.includes("cathedral")||nm.includes("basilica"))m*=3;
  else if(nm.includes("tabernacle")||nm.includes("temple"))m*=1.6;
  else if(/\b(mega|megachurch)\b/.test(nm))m*=8;
  if(/^first\s/.test(nm)||/\bfirst (baptist|methodist|lutheran|presbyterian)\b/.test(nm))m*=1.5;
  if(nm.includes("chapel")||nm.includes("capilla"))m*=0.6;
  else if(/\b(mission|misión)\b/.test(nm)&&!nm.includes("missionary"))m*=0.65;
  else if(nm.includes("house church")||nm.includes("home church"))m*=0.2;
  const mega=/\b(saddleback|lakewood|elevation|life\.?church|north ?point|willow creek|gateway church|church of the highlands)\b/;
  if(mega.test(nm))m*=10;
  const sc=svcC(tags);if(sc>=3)m*=2;else if(sc===2)m*=1.5;
  const tc=Object.keys(tags).length;if(tc>=15)m*=1.3;else if(tc>=10)m*=1.15;else if(tc<=3)m*=0.9;
  if(tags.website||tags["contact:website"])m*=1.15;
  if(tags.wikidata||tags.wikipedia)m*=2;
  if(!mega.test(nm))m=Math.min(m,6);
  return Math.max(10,Math.min(Math.round(est*m*(0.92+seed(String(oid))*0.32)),25000));
}

function city(t:Record<string,string>):string{
  for(const k of["addr:city","addr:town","addr:village","addr:hamlet","addr:suburb"])if(t[k])return t[k];
  if(t["is_in"]){const p=t["is_in"].split(",")[0]?.trim();if(p)return p;}
  return t["addr:place"]||"";
}

// ── Overpass ──
const OVP=["https://overpass-api.de/api/interpreter","https://overpass.kumi.systems/api/interpreter"];

// Must exceed the `[timeout:90]` in bQ — at 60s the client gave up 30s before
// Overpass did, turning slow-but-successful queries into spurious failures.
const OVP_CLIENT_TIMEOUT_MS=110000;
// Overpass is a free shared resource; identify ourselves as its usage policy asks.
const OVP_UA="HeresMyChurch/1.0 (+https://heresmychurch.com)";

async function ovpF(ep:string,q:string,ms=OVP_CLIENT_TIMEOUT_MS):Promise<Response>{
  const c=new AbortController(),t=setTimeout(()=>c.abort(),ms);
  try{return await fetch(ep,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","User-Agent":OVP_UA},body:`data=${encodeURIComponent(q)}`,signal:c.signal});}
  finally{clearTimeout(t);}
}
async function ovpQ(q:string,label:string):Promise<any[]>{
  const errs:string[]=[];
  for(const ep of OVP){
    for(let a=0;a<=1;a++){
      try{
        const r=await ovpF(ep,q);
        if(r.status===429||r.status===504){
          // Record it: silently retrying left "Overpass fail X: " with an empty
          // reason, which is useless when a run dies mid-region.
          errs.push(`${r.status}`);
          // Overpass is rate-limited and free; back off properly rather than
          // hammering it 3s later.
          await new Promise(r=>setTimeout(r,(a+1)*15000));
          continue;
        }
        if(!r.ok){errs.push(`${r.status}`);break;}
        return(await r.json()).elements||[];
      }catch(e:any){errs.push(e?.name==="AbortError"?"timeout":String(e));if(e?.name==="AbortError")break;await new Promise(r=>setTimeout(r,1000));}
    }
  }
  throw new Error(`Overpass fail ${label}: ${errs.join("|")}`);
}
function bQ(iso:string,bbox?:[number,number,number,number]):string{
  const f=bbox?`(area.searchArea)(${bbox.join(",")})`:"(area.searchArea)";
  // Verified: this limit is honoured — a whole-state Iowa query returns all
  // 5,361 elements. fetchArea splits any area that comes back near it.
  return`[out:json][timeout:90];area["ISO3166-2"="${iso}"]->.searchArea;(node["amenity"="place_of_worship"]["religion"="christian"]${f};way["amenity"="place_of_worship"]["religion"="christian"]${f};relation["amenity"="place_of_worship"]["religion"="christian"]${f};);out geom ${OVP_REQUEST_LIMIT};`;
}
/** Bbox-only query when ISO3166-2 areas are missing/stale (e.g. FR-75 → FR-75C). */
function bboxOnlyQ(bbox:[number,number,number,number]):string{
  const b=bbox.join(",");
  return`[out:json][timeout:90];(node["amenity"="place_of_worship"]["religion"="christian"](${b});way["amenity"="place_of_worship"]["religion"="christian"](${b});relation["amenity"="place_of_worship"]["religion"="christian"](${b}););out geom ${OVP_REQUEST_LIMIT};`;
}
/** ISO areas that are too large / shared for area∩bbox cell walks.
 *  English ITL1 regions all share GB-ENG; resolving that nation area + bbox
 *  routinely blows past Supabase's 150s wall. parse() still clips to region bounds. */
const OVP_BBOX_ONLY_ISO=new Set(["GB-ENG"]);

async function ovpForRegion(st:string,bbox?:[number,number,number,number]):Promise<any[]>{
  const iso=regionIso(st);
  const label=bbox?`${st}-cell`:st;
  if(bbox&&OVP_BBOX_ONLY_ISO.has(iso)){
    return await ovpQ(bboxOnlyQ(bbox),`${label}-bbox`);
  }
  try{
    let els=await ovpQ(bQ(iso,bbox),label);
    // Stale ISO tags (Paris FR-75→FR-75C) or missing Overpass areas return [].
    // Fall back to the cell bbox; parse() still clips to region bounds.
    if(!els.length&&bbox){
      console.log(`[${st}] ISO area ${iso} empty — falling back to bbox-only`);
      els=await ovpQ(bboxOnlyQ(bbox),`${label}-bbox`);
    }
    return els;
  }catch(e){
    // Don't burn the whole 150s wall on ISO retries then die — bbox-only is
    // usually what succeeds for dense UK/EU cells after an Overpass timeout.
    if(bbox){
      console.log(`[${st}] ISO query failed (${e}) — falling back to bbox-only`);
      return await ovpQ(bboxOnlyQ(bbox),`${label}-bbox`);
    }
    throw e;
  }
}
function splitB(b:[number,number,number,number]):[number,number,number,number][]{const[s,w,n,e]=b,mL=(s+n)/2,mN=(w+e)/2;return[[s,w,mL,mN],[s,mN,mL,e],[mL,w,n,mN],[mL,mN,n,e]];}

// ── Adaptive area splitting ──
// bQ asks for `out geom 10000`, but public Overpass instances commonly cap a
// response well below that and return it with no error and no indication it was
// truncated. Nothing used to check, so over-cap regions silently lost churches:
// re-populating with finer areas took Iowa 3,964 -> 5,174 and Texas
// 14,765 -> 16,596 (docs/future/quadrant-gap-fix.md).
//
// So treat any response at or above the suspect size as possibly incomplete and
// subdivide rather than trust it. Splitting when it wasn't needed only costs an
// extra query — results are deduped by id — whereas trusting a capped response
// loses data permanently. This replaces the hand-curated BIG list: depth is
// decided by what comes back, not by guessing which regions are large.
// Measured, not assumed: a whole-state Iowa query returns all 5,361 elements in
// one response, so the `out geom 10000` limit is honoured and the old "may cap
// at 2000" note was wrong. Sit just under the requested limit — splitting below
// it only multiplies queries (an over-eager 1,900 pushed Texas past Supabase's
// 150s function timeout), while anything at the limit is genuinely suspect.
const OVP_REQUEST_LIMIT=10000;
const OVP_TRUNCATION_SUSPECT=OVP_REQUEST_LIMIT-500;
const OVP_MAX_SPLIT_DEPTH=4; // up to 256 cells; guards against runaway recursion
const OVP_PACE_MS=500;

async function fetchArea(
  iso:string,
  bbox:[number,number,number,number],
  st:string,
  label:string,
  seen:Set<string>,
  out:any[],
  depth=0,
):Promise<void>{
  const subdivide=async(why:string)=>{
    if(depth>=OVP_MAX_SPLIT_DEPTH){console.log(`[${label}] ${why} but at max depth — keeping what we have`);return false;}
    console.log(`[${label}] ${why} — splitting`);
    const cells=splitB(bbox);
    for(let i=0;i<cells.length;i++){
      await fetchArea(iso,cells[i],st,`${label}.${i+1}`,seen,out,depth+1);
      if(i<cells.length-1)await new Promise(r=>setTimeout(r,OVP_PACE_MS));
    }
    return true;
  };

  let els:any[];
  try{
    // Shared nation ISOs (GB-ENG) must not go through area∩bbox — same hang as
    // populate-cell. Prefer bbox-only; parse() clips to the ITL1 region.
    els=await ovpQ(OVP_BBOX_ONLY_ISO.has(iso)?bboxOnlyQ(bbox):bQ(iso,bbox),label);
  }catch(e){
    if(!OVP_BBOX_ONLY_ISO.has(iso)){
      try{
        console.log(`[${label}] ISO query failed (${e}) — trying bbox-only before split`);
        els=await ovpQ(bboxOnlyQ(bbox),`${label}-bbox`);
      }catch(e2){
        // ovpQ has already exhausted both endpoints and its retries. A smaller area
        // often succeeds where the whole one timed out, so split before giving up.
        if(await subdivide(`query failed (${e2})`))return;
        throw e2;
      }
    }else{
      if(await subdivide(`query failed (${e})`))return;
      throw e;
    }
  }

  if(els.length>=OVP_TRUNCATION_SUSPECT){
    if(await subdivide(`${els.length} elements — likely capped`))return;
  }

  for(const c of parse(els,st)){if(!seen.has(c.id)){seen.add(c.id);out.push(c);}}
}

// RULES canonicalises denominations with US names, which read wrong elsewhere:
// an Anglican church in Canada is not "Episcopal", and OSM's `denomination=united`
// is the United Church of Canada — the country's largest Protestant body — not a
// bare "United". Applied after normD so the OSM tag still drives the match.
const DENOM_BY_COUNTRY:Record<string,Record<string,string>>={
  CA:{Episcopal:"Anglican",United:"United Church of Canada"},
  GB:{Episcopal:"Anglican"},
  IE:{Episcopal:"Anglican"},
  FR:{Episcopal:"Anglican"},
  DE:{Episcopal:"Anglican"},
  NL:{Episcopal:"Anglican"},
  BE:{Episcopal:"Anglican"},
  ES:{Episcopal:"Anglican"},
  IT:{Episcopal:"Anglican"},
  PT:{Episcopal:"Anglican"},
  AT:{Episcopal:"Anglican"},
  CH:{Episcopal:"Anglican"},
  SE:{Episcopal:"Anglican"},
  NO:{Episcopal:"Anglican"},
  DK:{Episcopal:"Anglican"},
  FI:{Episcopal:"Anglican"},
  PL:{Episcopal:"Anglican"},
  AU:{Episcopal:"Anglican",United:"Uniting Church in Australia"},
};
function localizeDenom(d:string,cc:string):string{return DENOM_BY_COUNTRY[cc]?.[d]??d;}

function parse(els:any[],st:string):any[]{
  const b=regionBounds(st);
  return els.map((el:any,i:number)=>{
    // out geom: nodes have lat/lon; ways/relations have bounds (and geometry array)
    let lat=el.lat,lng=el.lon;
    if(!lat&&el.bounds){lat=(el.bounds.minlat+el.bounds.maxlat)/2;lng=(el.bounds.minlon+el.bounds.maxlon)/2;}
    if(!lat&&el.center){lat=el.center.lat;lng=el.center.lon;}
    if(!lat||!lng)return null;
    if(b){const[s,w,n,e]=b;if(lat<s-0.01||lat>n+0.01||lng<w-0.01||lng>e+0.01)return null;}
    const t=el.tags||{};
    if(isInactiveChurch(t))return null;
    const denomination=normD(t);
    if(isBlockedDenomination(denomination))return null;
    const sqft=getElArea(el);
    // Free geometry data after area calc to reduce memory for large states
    if(el.geometry)el.geometry=undefined;
    if(el.members)for(const m of el.members)if(m.geometry)m.geometry=undefined;
    const attendance=sqft>0?Math.max(10,Math.min(25000,Math.round(sqft/55))):estA(t,el.id,el.type);
    // country/region are the country-namespaced identity the app is moving to;
    // `state` stays populated for US back-compat while both are in use.
    const reg=INTL_REGIONS[st.toUpperCase()];
    const cc=reg?.cc??"US";
    const street=t["addr:street"]?`${t["addr:housenumber"]||""} ${t["addr:street"]}`.trim():"";
    const postcode=t["addr:postcode"]||t["addr:eircode"]||"";
    const address=street&&postcode?`${street}, ${postcode}`:street||postcode||"";
    const phone=t.phone||t["contact:phone"]||t["contact:mobile"]||"";
    const rawServiceTimes=t.service_times||t["service_times:sunday"]||t.opening_hours||"";
    // Prefer dedicated service_times tags; opening_hours is often office hours — still normalize when present.
    const serviceTimes=normalizeServiceTimes(rawServiceTimes);
    const obj:any={
      id:cc==="US"?`${st}-${el.id||i}`:`${cc}-${st}-${el.id||i}`,
      name:t.name||t["name:en"]||"Unnamed Church",
      lat,lng,
      denomination:localizeDenom(denomination,cc),
      attendance,
      state:st.toUpperCase(),
      country:cc,
      region:reg?.iso??`US-${st.toUpperCase()}`,
      city:city(t),
      address,
      website:t.website||t["contact:website"]||"",
    };
    if(phone)obj.phone=phone;
    if(serviceTimes)obj.serviceTimes=serviceTimes;
    if(postcode)obj.postcode=postcode;
    if(sqft>0)obj.buildingSqft=Math.round(sqft);
    return obj;
  }).filter(Boolean);
}

async function fetchCh(st:string):Promise<any[]>{
  const info=gS(st);if(!info)throw new Error(`Unknown: ${st}`);
  const iso=regionIso(st),b=regionBounds(st);
  const seen=new Set<string>();const all:any[]=[];

  if(b){
    // Every region goes through the adaptive path: it starts with one whole-area
    // query and only splits if that comes back capped or fails, so small regions
    // cost exactly what they used to.
    await fetchArea(iso,b,st,st,seen,all,0);
  }else{
    const els=await ovpQ(bQ(iso),st);
    for(const c of parse(els,st)){if(!seen.has(c.id)){seen.add(c.id);all.push(c);}}
  }

  if(st.toUpperCase()==="MD"){
    // DC has no map polygon of its own, so its churches live under Maryland.
    try{
      const dcB=B["DC"];
      if(dcB)await fetchArea("US-DC",dcB,"MD","DC",seen,all,0);
      else{const dc=await ovpQ(bQ("US-DC"),"DC");for(const c of parse(dc,"MD")){if(!seen.has(c.id)){seen.add(c.id);all.push(c);}}}
    }catch(_){}
  }
  console.log(`[${st}] fetched ${all.length} churches`);
  return all;
}

// ── shortId (8-digit, unique per state, for URLs) ──
function toShortId(id:string,state:string,existingShortId?:string):string{
  if(existingShortId&&/^\d{8}$/.test(existingShortId))return existingShortId;
  const st=state.toUpperCase();
  // US `TX-123…` or namespaced intl `CA-ON-123…` / `IE-IECO-123…`
  const m=id.match(new RegExp(`^(?:[A-Z]{2}-)?${st}-(\\d+)$`,"i"));
  if(m){
    const numPart=m[1];
    return numPart.length>=8?numPart.slice(0,8):numPart.padStart(8,"0");
  }
  if(id.startsWith("community-")){
    let h=0;for(let i=0;i<id.length;i++)h=((h<<5)-h+id.charCodeAt(i))|0;
    const n=Math.abs(h)%100000000;
    return n.toString().padStart(8,"0");
  }
  let h=0;for(let i=0;i<id.length;i++)h=((h<<5)-h+id.charCodeAt(i))|0;
  return Math.abs(h).toString().padStart(8,"0").slice(0,8);
}
/** Assign unique 8-digit shortIds per state; resolves collisions so each church has a distinct segment.
 *  Two-pass: first reserve stored (persisted) shortIds, then assign derived ones with deterministic collision resolution. */
function addShortIdsUnique(ch:any[],st:string):any[]{
  const used=new Set<string>();
  const result=ch.map((c:any)=>{
    const hasStored=c.shortId&&/^\d{8}$/.test(String(c.shortId));
    return {...c,_hasStored:hasStored,_storedSid:hasStored?String(c.shortId):null};
  });
  // Pass 1: reserve stored shortIds (these were persisted during populate)
  for(const c of result){
    if(c._hasStored&&!used.has(c._storedSid)){used.add(c._storedSid);c.shortId=c._storedSid;}
    else if(c._hasStored){c._hasStored=false;} // collision with another stored id — re-derive
  }
  // Pass 2: assign shortIds for churches that don't have a reserved one
  for(const c of result){
    if(c._hasStored){delete c._hasStored;delete c._storedSid;continue;}
    let sid=toShortId(c.id,c.state||st);
    // Deterministic collision resolution: hash id + attempt
    let attempt=1;
    while(used.has(sid)){let h=0;const key=`${c.id}:${attempt}`;for(let i=0;i<key.length;i++)h=((h<<5)-h+key.charCodeAt(i))|0;sid=(Math.abs(h)%90000000+10000000).toString();attempt++;}
    used.add(sid);c.shortId=sid;
    delete c._hasStored;delete c._storedSid;
  }
  return result;
}
function addShortIds(ch:any[],st:string):any[]{return ch.map((c:any)=>({...c,shortId:toShortId(c.id,c.state||st,c.shortId)}));}

// ── Search index (include shortId so search returns unique segment per church) ──
function buildIdx(ch:any[]){return ch.map((c:any)=>({id:c.id,shortId:c.shortId,n:c.name||"",c:c.city||"",d:c.denomination||"",a:c.attendance||0,ad:c.address||"",la:c.lat||0,lo:c.lng||0,w:c.website||"",st:c.serviceTimes||"",p:c.phone||"",e:c.email||""}));}
async function writeIdx(st:string,ch:any[],fromPublication=false){if(hasPublicationQueue()&&!fromPublication)return;const idx=buildIdx(ch);await setSidx(st,idx);await syncSearchRegion(regionCountry(st),st,idx);await persistStateReviewStats(st,ch);}

// Preserve user/community-submitted fields when overwriting cache (populate force, refresh-attendance).
const USER_FIELDS_TO_PRESERVE=["shortId","homeCampusId","website","serviceTimes","languages","ministries","pastorName","phone","email","lastVerified","buildingSqft","listingStatus","relocatedFrom","relocatedTo"] as const;
function mergeUserFieldsFromExisting(existingChurches:any[],newChurches:any[]):void{
  if(!Array.isArray(existingChurches)||!existingChurches.length)return;
  const oldById=new Map<string,any>();
  for(const c of existingChurches)if(c&&c.id)oldById.set(c.id,c);
  for(const c of newChurches){
    if(!c||!c.id)continue;
    const old=oldById.get(c.id);if(!old)continue;
    for(const f of USER_FIELDS_TO_PRESERVE){
      const v=old[f];
      if(v===undefined)continue;
      if(f==="buildingSqft"&&(c.buildingSqft!=null&&c.buildingSqft>0))continue;
      (c as any)[f]=v;
    }
  }
}

// Shared normalization and tokenization helpers for search. Keep in sync with
// src/app/components/search-normalize.ts on the frontend.
function tokenizeSearchText(text:string):string[]{
  const norm=normalizeSearchText(text);
  if(!norm)return[];
  const parts=norm.split(" ").filter(Boolean);
  const seen=new Set<string>();
  const tokens:string[]=[];
  for(const p of parts){
    if(!seen.has(p)){seen.add(p);tokens.push(p);}
  }
  return tokens;
}

function levenshteinDistance(a:string,b:string):number{
  const m=a.length,n=b.length;
  if(m===0)return n;
  if(n===0)return m;
  const prev=new Array<number>(n+1);
  const curr=new Array<number>(n+1);
  for(let j=0;j<=n;j++)prev[j]=j;
  for(let i=1;i<=m;i++){
    curr[0]=i;
    const ca=a.charCodeAt(i-1);
    for(let j=1;j<=n;j++){
      const cb=b.charCodeAt(j-1);
      if(ca===cb)curr[j]=prev[j-1];
      else{
        const insert=curr[j-1]+1;
        const remove=prev[j]+1;
        const replace=prev[j-1]+1;
        curr[j]=insert<remove?(insert<replace?insert:replace):remove<replace?remove:replace;
      }
    }
    for(let j=0;j<=n;j++)prev[j]=curr[j];
  }
  return prev[n];
}

function tokenSimilarity(a:string,b:string):number{
  const ta=normalizeSearchText(a);
  const tb=normalizeSearchText(b);
  if(!ta||!tb)return 0;
  if(ta===tb)return 1;
  const maxLen=Math.max(ta.length,tb.length);
  if(!maxLen)return 0;
  const dist=levenshteinDistance(ta,tb);
  const sim=1-dist/maxLen;
  return sim<0?0:sim;
}

// Relevance scoring: keep in sync with src/app/components/search-scoring.ts
const PHRASE=1000,ALL_IN_NAME=500,NAME_STARTS=300,TOK_NAME=50,TOK_LOC=30;
function scoreMatch(qRaw:string,n:string,ci:string,ad:string):number{
  const qNorm=normalizeSearchText(qRaw);
  if(!qNorm)return 0;
  const tokens=tokenizeSearchText(qNorm);
  if(!tokens.length)return 0;
  const nameNorm=normalizeSearchText(n);
  const cityNorm=normalizeSearchText(ci);
  const addressNorm=normalizeSearchText(ad);
  const nameTokens=tokenizeSearchText(n);
  const cityTokens=tokenizeSearchText(ci);
  const addressTokens=tokenizeSearchText(ad);
  let s=0;
  if(nameNorm.includes(qNorm))s+=PHRASE;
  const bestSimIn=(token:string,arr:string[]):number=>{
    let best=0;
    for(const t of arr){
      const sim=tokenSimilarity(token,t);
      if(sim>best)best=sim;
      if(best>=1)break;
    }
    return best;
  };
  const allInName=tokens.every((t:string)=>bestSimIn(t,nameTokens)>=0.9);
  if(allInName)s+=ALL_IN_NAME;
  if(tokens.length>0&&nameTokens.length>0){
    const firstToken=tokens[0];
    const firstNameToken=nameTokens[0];
    if(tokenSimilarity(firstToken,firstNameToken)>=0.85)s+=NAME_STARTS;
  }
  for(const t of tokens){
    const sim=bestSimIn(t,nameTokens);
    if(sim>=0.9)s+=TOK_NAME;
    else if(sim>=0.7)s+=Math.round(TOK_NAME*(sim-0.6));
  }
  for(const t of tokens){
    const simCity=bestSimIn(t,cityTokens);
    const simAddr=bestSimIn(t,addressTokens);
    const best=simCity>simAddr?simCity:simAddr;
    if(best>=0.85)s+=TOK_LOC;
    else if(best>=0.7)s+=Math.round(TOK_LOC*(best-0.6));
  }
  return s;
}

/** Lean church reference for partner APIs (Harvous-first). */
type LeanChurchRef={
  id:string;
  shortId:string;
  name:string;
  city:string;
  state:string;
  country?:string;
  address?:string;
  denomination?:string;
  lat:number;
  lng:number;
  lastVerified?:number;
};

function toLeanChurchRef(e:any,st:string,isIdx:boolean):LeanChurchRef{
  const realSt=((e.state||st)||"").toUpperCase()==="DC"?"MD":((e.state||st)||"").toUpperCase();
  const n=isIdx?(e.n||""):(e.name||"");
  const ci=isIdx?(e.c||""):(e.city||"");
  const d=isIdx?(e.d||""):(e.denomination||"");
  const ad=isIdx?(e.ad||""):(e.address||"");
  const sid=(e.shortId&&/^\d{8}$/.test(String(e.shortId)))?String(e.shortId):toShortId(e.id,realSt,e.shortId);
  const ref:LeanChurchRef={
    id:e.id,
    shortId:sid,
    name:n||"Unknown Church",
    city:ci||"",
    state:realSt,
    lat:isIdx?(e.la||0):(e.lat||0),
    lng:isIdx?(e.lo||0):(e.lng||0),
  };
  if(ad)ref.address=ad;
  if(d)ref.denomination=d;
  const cc=(!isIdx&&typeof e.country==="string"&&e.country)?String(e.country).toUpperCase():regionCountry(realSt);
  if(cc)ref.country=cc;
  if(!isIdx&&typeof e.lastVerified==="number")ref.lastVerified=e.lastVerified;
  return ref;
}

function normalizePartnerState(raw:string):string{
  let st=(raw||"").toUpperCase().trim();
  if(st==="DC")st="MD";
  return st;
}

async function loadStateSearchItems(st:string):Promise<{items:any[];isIdx:boolean}|null>{
  const realSt=normalizePartnerState(st);
  try{
    // Prefer namespaced dual-read helpers (churches:sidx:US:TX → legacy churches:sidx:TX).
    const idxKey=await getSidxCached(realSt);
    if(Array.isArray(idxKey)&&idxKey.length)return{items:idxKey,isIdx:true};
    // DC folded into MD for API; also try DC key if MD empty
    if(realSt==="MD"){
      const dcIdx=await getSidxCached("DC","US");
      if(Array.isArray(dcIdx)&&dcIdx.length){
        const mdRaw=await getChurchesCached("MD","US");
        const md=Array.isArray(mdRaw)?mdRaw:[];
        if(md.length){
          const withShort=addShortIdsUnique(md,"MD");
          return{items:withShort,isIdx:false};
        }
      }
    }
    const raw=await getChurchesCached(realSt);
    if(Array.isArray(raw)&&raw.length)return{items:raw,isIdx:false};
    if(realSt==="MD"){
      const dc=await getChurchesCached("DC","US");
      if(Array.isArray(dc)&&dc.length)return{items:dc.map((x:any)=>({...x,state:"MD"})),isIdx:false};
    }
  }catch(_){}
  return null;
}

/** State-scoped fuzzy search over sidx (or full array fallback). Shared by partner /v1. */
async function searchChurchesInState(qRaw:string,st:string,limit:number):Promise<LeanChurchRef[]>{
  const q=qRaw.toLowerCase().trim();
  if(!q||q.length<2)return[];
  const realSt=normalizePartnerState(st);
  if(!gS(realSt))return[];
  const loaded=await loadStateSearchItems(realSt);
  if(!loaded)return[];
  let{items,isIdx}=loaded;
  if(realSt==="MD"&&isIdx){
    // Merge DC index entries into MD search when using sidx
    try{
      const dcIdx=await getSidxCached("DC","US");
      if(Array.isArray(dcIdx)&&dcIdx.length)items=items.concat(dcIdx);
    }catch(_){}
  }else if(realSt==="MD"&&!isIdx){
    try{
      const dc=await getChurchesCached("DC","US");
      if(Array.isArray(dc)&&dc.length){
        // Copy: items may be a shared cached array.
        const ids=new Set(items.map((c:any)=>c.id));
        items=items.concat(dc.filter((x:any)=>!ids.has(x.id)).map((x:any)=>({...x,state:"MD"})));
      }
    }catch(_){}
  }
  const searchTokens=tokenizeSearchText(q);
  const candidates:Array<LeanChurchRef&{score:number}>=[];
  const seen=new Set<string>();
  for(const e of items){
    const n=isIdx?(e.n||""):(e.name||"");
    const ci=isIdx?(e.c||""):(e.city||"");
    const d=isIdx?(e.d||""):(e.denomination||"");
    const ad=isIdx?(e.ad||""):(e.address||"");
    if(searchTokens.length){
      const blobTokens=tokenizeSearchText(`${n} ${ci} ${d} ${ad}`);
      if(!blobTokens.length)continue;
      const blobSet=new Set<string>(blobTokens);
      let matchCount=0;
      for(const t of searchTokens){if(blobSet.has(t))matchCount++;}
      const minRequired=searchTokens.length<=2?searchTokens.length:Math.max(1,Math.ceil(searchTokens.length*0.6));
      if(matchCount<minRequired)continue;
    }
    const k=`${n.toLowerCase().replace(/[^a-z0-9]/g,"")}|${ci.toLowerCase().replace(/[^a-z0-9]/g,"")}|${ad.toLowerCase().replace(/[^a-z0-9]/g,"")}|${realSt}`;
    if(seen.has(k))continue;seen.add(k);
    const ref=toLeanChurchRef(e,realSt,isIdx);
    candidates.push({score:scoreMatch(q,n,ci,ad),...ref});
  }
  candidates.sort((a,b)=>b.score-a.score||(a.name||"").localeCompare(b.name||""));
  return candidates.slice(0,limit).map(({score,...r})=>r);
}

// ── App ──
const app=new Hono();

// Anything that escapes a handler: log it, return generic JSON (no internal error text).
app.onError((err,c)=>{console.error(`Unhandled ${c.req.method} ${c.req.path}:`,err);return c.json({error:SERVER_ERROR_MSG},500);});
app.notFound((c)=>c.json({error:"Not found"},404));
app.use(
  "/*",
  cors({
    origin: "*",
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "apikey",
      "x-client-info",
      "X-Client-Info",
      "Prefer",
      "x-partner-key",
      "X-Partner-Key",
      "x-moderator-key",
    ],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    maxAge: 86400,
  }),
);

// Malformed JSON bodies are a client error (400), not a 500 with a raw SyntaxError.
app.use("*",async(c,next)=>{
  const m=c.req.method;
  if((m==="POST"||m==="PUT"||m==="PATCH")&&(c.req.header("content-type")||"").includes("application/json")){
    const text=await c.req.raw.clone().text();
    if(text.trim()){try{JSON.parse(text);}catch{return c.json({error:"Invalid JSON body"},400);}}
  }
  await next();
});

const SERVER_ERROR_MSG="Something went wrong. Please try again.";
// Log the real error server-side; never send internal error text to clients.
function serverError(c:any,e:unknown){
  if(e instanceof EditConflictError)return c.json({error:e.message,code:e.code},409);
  console.error(`${c.req.method} ${c.req.path} failed:`,e);
  return c.json({error:SERVER_ERROR_MSG},500);
}

const P="/make-server-283d8046";

// Maintenance freeze (MAINTENANCE_READONLY): reads keep working, and anything that changes data
// gets a clean 503. The exempt routes are what a cutover itself needs, and check the moderator key.
// Resolve a Cloudflare Access reviewer once per request, so key checks below stay synchronous.
app.use("*",async(c,next)=>{
  const known=trustedReviewer(c.req.raw);
  if(known){(c as any).set("reviewer",known);return next();}
  const token=c.req.header("cf-access-jwt-assertion");
  if(token){const r=await verifyAccessJwt(token);if(r)(c as any).set("reviewer",r);}
  return next();
});
const FREEZE_EXEMPT=new Set([`${P}/churches/search/backfill`,`${P}/admin/publish-static`,`${P}/moderate/review-index/backfill`]);
app.use("*",async(c,next)=>{
  const m=c.req.method;
  if(!env("MAINTENANCE_READONLY")||m==="GET"||m==="HEAD"||m==="OPTIONS")return next();
  if(FREEZE_EXEMPT.has(c.req.path)||c.req.path.startsWith(`${P}/admin/migrate/`))return next();
  c.header("Retry-After","300");
  return c.json({error:"maintenance"},503);
});

// ── In-memory cache for churches:meta (read on nearly every endpoint, changes rarely) ──
let _metaCache:{data:any;ts:number}|null=null;
const META_TTL=60_000; // 60s
const META_FETCH_TIMEOUT=4_000;
const META_FAIL_BACKOFF=30_000;
let _metaFailUntil=0;
let _metaReadInFlight:Promise<any>|null=null;
let _metaReadStartedAt=0;
function readMetaForReaders(){
  // Concurrent readers share one DB read, so a recovering DB isn't hit by a burst.
  // On Workers, a request's fetches and timers are cancelled when that request ends (e.g. the
  // visitor navigates away), so a read it started may never settle; every later request in the
  // isolate then awaited it forever (0ms CPU, no logs, client timeout). Keep the read alive with
  // waitUntil, and never join a read that is already past its own timeout.
  const dead=_metaReadInFlight&&Date.now()-_metaReadStartedAt>META_FETCH_TIMEOUT+1_000;
  if(!_metaReadInFlight||dead){
    let timer:number|undefined;
    _metaReadStartedAt=Date.now();
    const p:Promise<any>=Promise.race([
      kv.get("churches:meta"),
      new Promise<never>((_,rej)=>{timer=setTimeout(()=>rej(new Error("churches:meta read timed out")),META_FETCH_TIMEOUT);}),
    ]).then(
      (m)=>{_metaCache={data:m,ts:Date.now()};_metaFailUntil=0;return m;},
      (e)=>{_metaFailUntil=Date.now()+META_FAIL_BACKOFF;throw e;},
    ).finally(()=>{clearTimeout(timer);if(_metaReadInFlight===p)_metaReadInFlight=null;});
    _metaReadInFlight=p;
    waitUntil(p);
  }
  return _metaReadInFlight!;
}
// When the DB is slow or down, readers get the last good copy instead of failing every endpoint,
// and skip the DB entirely for META_FAIL_BACKOFF after a failed read.
// Writers (read-modify-write of churches:meta) pass allowStale=false: they always read fresh and
// never write back stale counts.
async function getMeta(allowStale=true){
  if(_metaCache&&Date.now()-_metaCache.ts<META_TTL)return _metaCache.data;
  if(!allowStale){
    const m=await kv.get("churches:meta");
    _metaCache={data:m,ts:Date.now()};_metaFailUntil=0;return m;
  }
  if(Date.now()<_metaFailUntil){
    if(_metaCache)return _metaCache.data;
    throw new Error("churches:meta unavailable (backing off after failed read)");
  }
  try{
    return await readMetaForReaders();
  }catch(e){
    if(_metaCache){console.warn("getMeta: serving stale meta:",e);return _metaCache.data;}
    throw e;
  }
}
// Expire rather than drop, so a stale copy survives as a fallback if the next read fails.
function invalidateMetaCache(){if(_metaCache)_metaCache.ts=0;}

app.get(`${P}/health`,(c)=>c.json({status:"ok",v:6}));

app.get(`${P}/og-image`,async(c)=>{
  try{
    // Renderer is registered by the entry point (Supabase: og-image.tsx; Workers: proxy/workers-og).
    const generateOgImage=renderOgImage;
    const type=(c.req.query("type")||"state") as "state"|"church";
    const stateAbbrev=(c.req.query("state")||"").toUpperCase().trim();
    if(type==="state"){
      const info=gS(stateAbbrev);
      const stateName=info?.n||stateAbbrev||"Churches";
      const res=await generateOgImage({type:"state",stateName});
      return res;
    }
    const name=decodeURIComponent(c.req.query("name")||"Church");
    const city=decodeURIComponent(c.req.query("city")||"");
    const denomination=decodeURIComponent(c.req.query("denomination")||"");
    const res=await generateOgImage({type:"church",churchName:name,city:city||undefined,stateAbbrev:stateAbbrev||undefined,denomination:denomination||undefined});
    return res;
  }catch(e){
    console.error("og-image error:",e);
    return c.json({error:"Failed to generate OG image"},500);
  }
});

// Body of GET /churches/states; also published to R2 as states.json.
async function buildStatesPayload(allowStale=true){
  const meta=await getMeta(allowStale);const sc:Record<string,number>={...(meta?.stateCounts||{})};
  const dc=getCount(sc,"DC","US");if(dc){setCount(sc,"MD",getCount(sc,"MD","US")+dc,"US");deleteCount(sc,"DC","US");}
  // Count only US states. stateCounts may hold non-US regions under "CA:PE" etc.
  const states=US.map(s=>{const n=getCount(sc,s.a,"US");return{abbrev:s.a,name:s.n,lat:s.la,lng:s.lo,churchCount:n,isPopulated:!!n};});
  return{states,totalChurches:states.reduce((a,s)=>a+s.churchCount,0),populatedStates:states.filter(s=>s.isPopulated).length};
}

app.get(`${P}/churches/states`,async(c)=>{
  try{
    const body=await buildStatesPayload();
    // Counts change only on populate/add; let browsers reuse a recent copy and refresh in the background.
    c.header("Cache-Control","public, max-age=60, stale-while-revalidate=600");
    return c.json(body);
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({states:[],totalChurches:0,populatedStates:0,error:SERVER_ERROR_MSG},500);}
});

// World choropleth: one row per supported country with church totals.
app.get(`${P}/churches/countries`,async(c)=>{
  try{
    const meta=await getMeta();const sc:Record<string,number>={...(meta?.stateCounts||{})};
    const byCc=new Map<string,{churchCount:number;populatedRegions:number;regionCount:number}>();
    // US from the US table
    let usCount=0,usPop=0;
    for(const s of US){const n=getCount(sc,s.a,"US");usCount+=n;if(n)usPop++;}
    byCc.set("US",{churchCount:usCount,populatedRegions:usPop,regionCount:US.length});
    // Non-US from INTL_REGIONS
    for(const r of Object.values(INTL_REGIONS)){
      const cur=byCc.get(r.cc)||{churchCount:0,populatedRegions:0,regionCount:0};
      cur.regionCount++;
      const n=getCount(sc,r.a,r.cc);
      cur.churchCount+=n;
      if(n)cur.populatedRegions++;
      byCc.set(r.cc,cur);
    }
    const ISO:Record<string,{name:string;isoNumeric:string}>={
      US:{name:"United States",isoNumeric:"840"},
      CA:{name:"Canada",isoNumeric:"124"},
      GB:{name:"United Kingdom",isoNumeric:"826"},
      IE:{name:"Ireland",isoNumeric:"372"},
      FR:{name:"France",isoNumeric:"250"},
      DE:{name:"Germany",isoNumeric:"276"},
      NL:{name:"Netherlands",isoNumeric:"528"},
      BE:{name:"Belgium",isoNumeric:"056"},
      ES:{name:"Spain",isoNumeric:"724"},
      IT:{name:"Italy",isoNumeric:"380"},
      PT:{name:"Portugal",isoNumeric:"620"},
      AT:{name:"Austria",isoNumeric:"040"},
      CH:{name:"Switzerland",isoNumeric:"756"},
      SE:{name:"Sweden",isoNumeric:"752"},
      NO:{name:"Norway",isoNumeric:"578"},
      DK:{name:"Denmark",isoNumeric:"208"},
      FI:{name:"Finland",isoNumeric:"246"},
      PL:{name:"Poland",isoNumeric:"616"},
      AU:{name:"Australia",isoNumeric:"036"},
    };
    // Ensure registered countries with zero churches still appear (coming soon).
    for(const code of Object.keys(ISO)){
      if(!byCc.has(code))byCc.set(code,{churchCount:0,populatedRegions:0,regionCount:code==="US"?US.length:Object.values(INTL_REGIONS).filter(r=>r.cc===code).length});
    }
    const countries=[...byCc.entries()].map(([code,v])=>({
      code,
      name:ISO[code]?.name||code,
      isoNumeric:ISO[code]?.isoNumeric||"",
      churchCount:v.churchCount,
      isPopulated:v.churchCount>0,
      regionCount:v.regionCount,
      populatedRegions:v.populatedRegions,
    })).sort((a,b)=>a.name.localeCompare(b.name));
    return c.json({countries,totalChurches:countries.reduce((a,x)=>a+x.churchCount,0)});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({countries:[],totalChurches:0,error:SERVER_ERROR_MSG},500);}
});

// Regions of a non-US country, shaped like /churches/states so the map can
// consume either without caring which country it is looking at.
app.get(`${P}/churches/regions/:country`,async(c)=>{
  try{
    const cc=c.req.param("country").toUpperCase();
    const meta=await getMeta();const sc:Record<string,number>={...(meta?.stateCounts||{})};
    const regions=Object.values(INTL_REGIONS)
      .filter(r=>r.cc===cc)
      .map(r=>{const n=getCount(sc,r.a,cc);return{abbrev:r.a,name:r.n,lat:r.la,lng:r.lo,churchCount:n,isPopulated:!!n};})
      .sort((a,b)=>a.name.localeCompare(b.name));
    if(!regions.length)return c.json({error:`No regions for country ${cc}`,regions:[],totalChurches:0},404);
    return c.json({country:cc,regions,totalChurches:regions.reduce((a,r)=>a+r.churchCount,0),populatedRegions:regions.filter(r=>r.isPopulated).length});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({regions:[],totalChurches:0,error:SERVER_ERROR_MSG},500);}
});

/** Human-readable place for search results when address/city are incomplete. */
function searchLocationLabel(r:{address?:string;city?:string;state:string;country?:string}):string{
  const addr=(r.address||"").trim(),city=(r.city||"").trim(),st=(r.state||"").trim().toUpperCase();
  const regionName=gS(st)?.n||st;
  const meaningful=(()=>{
    if(!addr||addr.length<5)return false;
    const an=addr.toLowerCase(),cn=city.toLowerCase(),sn=st.toLowerCase();
    if(cn&&an===cn)return false;
    const cs=[cn,sn].filter(Boolean).join(", ");
    if(cs&&an===cs)return false;
    return true;
  })();
  if(meaningful)return city?`${addr}, ${city}`:addr;
  if(city)return `${city}, ${regionName}`;
  return regionName?`Somewhere in ${regionName}`:"";
}

app.get(`${P}/churches/search`,async(c)=>{
  try{
    const rawQ=c.req.query("q")||"",q=rawQ.toLowerCase().trim();
    if(!q||q.length<2)return c.json({results:[],query:rawQ});
    const tokens=q.split(/\s+/).filter(Boolean);
    const meta=await getMeta();const sc:Record<string,number>={...(meta?.stateCounts||{})};
    const ccFilter=(c.req.query("country")||"").toUpperCase().trim();
    let pop=listPopulated(sc).filter(p=>!ccFilter||p.cc===ccFilter).map(p=>p.abbrev);
    // Fold DC into MD for search, matching historical behavior
    if(pop.includes("DC")){if(!pop.includes("MD"))pop.push("MD");pop=pop.filter(a=>a!=="DC");}
    pop=[...new Set(pop)];if(!pop.length)return c.json({results:[],query:rawQ});

    let stP=(c.req.query("state")||"").toUpperCase().trim();if(stP==="DC")stP="MD";
    const rawPriority=(c.req.query("priorityStates")||"").trim();
    const priorityStatesParam=rawPriority?rawPriority.split(",").map((s:string)=>s.trim().toUpperCase()).filter(Boolean).map((s:string)=>s==="DC"?"MD":s).filter((s:string)=>pop.includes(s)):[];

    let limit:number;
    if(stP&&pop.includes(stP))limit=Math.min(parseInt(c.req.query("limit")||"100")||100,200);
    else if(priorityStatesParam.length)limit=Math.min(parseInt(c.req.query("limit")||"20")||20,100);
    else limit=Math.min(parseInt(c.req.query("limit")||"10")||10,25);

    const sM:Record<string,string>={};
    for(const s of US){sM[s.a.toLowerCase()]=s.a;sM[s.n.toLowerCase()]=s.a;}
    sM["dc"]="MD";sM["d.c."]="MD";sM["district of columbia"]="MD";

    let target=pop,search=tokens;
    if(stP&&pop.includes(stP)){target=[stP];}
    else if(!priorityStatesParam.length){
      const det:string[]=[],txt:string[]=[],used=new Set<number>(),full=tokens.join(" ");
      for(const s of US){const ln=s.n.toLowerCase();if(ln.includes(" ")&&full.includes(ln)&&pop.includes(s.a)){if(!det.includes(s.a))det.push(s.a);const ws=ln.split(" ");let sf=0;for(const w of ws){for(let i=sf;i<tokens.length;i++){if(!used.has(i)&&tokens[i]===w){used.add(i);sf=i+1;break;}}}}}
      for(let i=0;i<tokens.length;i++){if(used.has(i))continue;const m=sM[tokens[i]];if(m&&pop.includes(m)){det.push(m);used.add(i);}else txt.push(tokens[i]);}
      if(det.length){target=[...new Set(det)];search=txt;}
    }

    let exp:string[];
    let numPriorityStates=0;
    if(priorityStatesParam.length&&!stP){
      const priorityOrdered=priorityStatesParam.filter((s:string)=>pop.includes(s));
      numPriorityStates=priorityOrdered.length;
      const rest=pop.filter((s:string)=>!priorityOrdered.includes(s));
      exp=[...priorityOrdered,...rest];if(exp.includes("MD")&&!exp.includes("DC"))exp.push("DC");
    }else{exp=[...target];if(target.includes("MD")&&!target.includes("DC"))exp.push("DC");}

    const COLLECT_CAP=priorityStatesParam.length?limit*5:500;
    const lastPriorityIdx=numPriorityStates>0?numPriorityStates-1:-1;
    const candidates:Array<{score:number,id:string,shortId:string,name:string,city:string,state:string,country:string,denomination:string,attendance:number,lat:number,lng:number,address:string,locationLabel:string}>=[];
    const seen=new Set<string>();
    let idx=0;
    const scoreQ=search.length<tokens.length?search.join(" "):q;
    const searchTokens=tokenizeSearchText(scoreQ);
    // Load indexes in batched chunks (one round trip per chunk, cached per isolate)
    // instead of one sequential read per region.
    const SIDX_CHUNK=8;
    let chunkStart=-1,chunkVals:any[]=[];
    // Indexed Postgres search when available: only matching rows come back,
    // grouped by region and fed through the same scoring loop below.
    const tableHits=searchTokens.length?await searchTable(searchTokens,exp):null;
    for(let si=0;si<exp.length;si++){
      const st=exp[si];
      if(candidates.length>=COLLECT_CAP)break;
      const realSt=st==="DC"?"MD":st;
      const resultCc=regionCountry(realSt);
      let items:any[]=null;
      try{
        if(tableHits){items=tableHits.get(st)??null;}
        else{
        if(chunkStart<0||si>=chunkStart+SIDX_CHUNK){
          chunkStart=si;
          chunkVals=await getSidxMany(exp.slice(si,si+SIDX_CHUNK));
        }
        const idxKey=chunkVals[si-chunkStart];
        if(Array.isArray(idxKey)&&idxKey.length){items=idxKey;}
        else{
          const raw=await getChurchesCached(st);
          if(Array.isArray(raw)&&raw.length)items=raw;
        }
        }
      }catch(_){}
      if(!Array.isArray(items)){idx++;continue;}
      const isIdx=items.length>0&&items[0]?.n!==undefined;
      for(const e of items){
        if(candidates.length>=COLLECT_CAP)break;
        const n=isIdx?e.n:(e.name||""),ci=isIdx?e.c:(e.city||""),d=isIdx?e.d:(e.denomination||""),ad=isIdx?e.ad:(e.address||"");
        if(searchTokens.length){
          const blobTokens=tokenizeSearchText(`${n} ${ci} ${d} ${ad}`);
          if(!blobTokens.length)continue;
          const blobSet=new Set<string>(blobTokens);
          let matchCount=0;
          for(const t of searchTokens){
            if(blobSet.has(t))matchCount++;
          }
          const minRequired=searchTokens.length<=2?searchTokens.length:Math.max(1,Math.ceil(searchTokens.length*0.6));
          if(matchCount<minRequired)continue;
        }
        const k=`${n.toLowerCase().replace(/[^a-z0-9]/g,"")}|${ci.toLowerCase().replace(/[^a-z0-9]/g,"")}|${ad.toLowerCase().replace(/[^a-z0-9]/g,"")}|${realSt}`;
        if(seen.has(k))continue;seen.add(k);
        const sid=(e.shortId&&/^\d{8}$/.test(e.shortId))?e.shortId:toShortId(e.id,realSt,e.shortId);
        const row={id:e.id,shortId:sid,name:n||"Unknown Church",city:ci,state:realSt,country:resultCc,denomination:d||"Unknown",attendance:isIdx?e.a:e.attendance,lat:isIdx?e.la:e.lat,lng:isIdx?e.lo:e.lng,address:ad||"",locationLabel:""};
        row.locationLabel=searchLocationLabel(row);
        candidates.push({score:scoreMatch(scoreQ,n,ci,ad),...row});
      }
      if(lastPriorityIdx>=0&&idx<=lastPriorityIdx&&candidates.length>=limit)break;
      idx++;
    }
    candidates.sort((a,b)=>b.score-a.score||(a.name||"").localeCompare(b.name||""));
    if(priorityStatesParam.length>0){
      const normSt=(x:string)=>((x||"").trim().toUpperCase());
      const p0=normSt(priorityStatesParam[0]);
      const pSet=new Set(priorityStatesParam.map(normSt));
      candidates.sort((a,b)=>{
        const sa=normSt(a.state),sb=normSt(b.state);
        const tierA=sa===p0?0:(pSet.has(sa)?1:2);
        const tierB=sb===p0?0:(pSet.has(sb)?1:2);
        if(tierA!==tierB)return tierA-tierB;
        return b.score-a.score||(a.name||"").localeCompare(b.name||"");
      });
    }
    const results=candidates.slice(0,limit).map(({score,...r})=>r);
    return c.json({results,query:rawQ,statesSearched:target.length,stateFilter:target.length<pop.length?target:undefined});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({results:[],query:rawQ,error:SERVER_ERROR_MSG},500);}
});

// ── Partner API (/v1) — Harvous-first lean church reference search ──
// Read per request (Workers only expose env once a request arrives).
const partnerApiKey=()=>env("PARTNER_API_KEY")||env("HARVOUS_API_KEY")||"";
const PARTNER_RATE_LIMIT=120;
const PARTNER_RATE_WINDOW_MS=60_000;

async function checkPartnerRateLimit(keyFingerprint:string):Promise<boolean>{
  const rlKey=`ratelimit:partner:${keyFingerprint}`;
  const raw=await kv.get(rlKey);
  const now=Date.now();
  const data=(!raw||(now-(raw.windowStart||0))>PARTNER_RATE_WINDOW_MS)
    ?{count:1,windowStart:now}
    :{count:(raw.count||0)+1,windowStart:raw.windowStart||now};
  if(data.count>PARTNER_RATE_LIMIT)return false;
  await kv.set(rlKey,data);
  return true;
}

function partnerKeyFingerprint(key:string):string{
  let h=0;for(let i=0;i<key.length;i++)h=((h<<5)-h+key.charCodeAt(i))|0;
  return Math.abs(h).toString(36);
}

app.use(`${P}/v1/*`,async(c,next)=>{
  if(c.req.method==="OPTIONS")return next();
  if(!partnerApiKey())return c.json({error:"Partner API not configured"},503);
  const provided=c.req.header("x-partner-key")||"";
  if(!provided||provided!==partnerApiKey())return c.json({error:"Unauthorized"},401);
  const ok=await checkPartnerRateLimit(partnerKeyFingerprint(provided));
  if(!ok)return c.json({error:"Rate limit exceeded. Try again shortly."},429);
  return next();
});

app.get(`${P}/v1/churches/search`,async(c)=>{
  try{
    const rawQ=c.req.query("q")||"";
    const st=normalizePartnerState(c.req.query("state")||"");
    if(!st||!gS(st)){
      return c.json({error:"state is required (2-letter US state abbrev)",results:[],query:rawQ},400);
    }
    if(!rawQ.trim()||rawQ.trim().length<2){
      c.header("Cache-Control","private, max-age=30");
      return c.json({results:[],query:rawQ});
    }
    const limit=Math.min(parseInt(c.req.query("limit")||"20")||20,50);
    const results=await searchChurchesInState(rawQ,st,limit);
    c.header("Cache-Control","private, max-age=30");
    return c.json({results,query:rawQ});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({results:[],query:c.req.query("q")||"",error:SERVER_ERROR_MSG},500);}
});

app.get(`${P}/v1/churches/by-id/:id`,async(c)=>{
  try{
    const id=c.req.param("id")||"";
    if(!id)return c.json({church:null,error:"Missing id"},400);
    const church=await findChurchLeanById(id);
    if(!church)return c.json({church:null,error:"Church not found"},404);
    c.header("Cache-Control","private, max-age=60");
    return c.json({church});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({church:null,error:SERVER_ERROR_MSG},500);}
});

/** Max lookback for partner change feed (protects edge + audit table). */
const PARTNER_CHANGES_MAX_LOOKBACK_MS=30*24*60*60*1000;

function parsePartnerSince(raw:string):{ok:true;iso:string}|{ok:false;error:string}{
  const s=(raw||"").trim();
  if(!s)return{ok:false,error:"since is required (ISO-8601 or ms epoch)"};
  let ms:number;
  if(/^\d+$/.test(s))ms=Number(s);
  else{
    ms=Date.parse(s);
    if(Number.isNaN(ms))return{ok:false,error:"since must be ISO-8601 or ms epoch"};
  }
  if(!Number.isFinite(ms)||ms<0)return{ok:false,error:"since must be a valid timestamp"};
  const now=Date.now();
  if(ms>now+60_000)return{ok:false,error:"since cannot be in the future"};
  if(now-ms>PARTNER_CHANGES_MAX_LOOKBACK_MS){
    return{ok:false,error:"since cannot be older than 30 days"};
  }
  // Pass a validated ISO string through untouched. `created_at` has microseconds and
  // `nextSince` echoes them back; rebuilding from ms truncated .181494 to .181, so
  // `created_at > since` kept returning the cursor row itself and the feed never advanced.
  if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})$/.test(s))return{ok:true,iso:s};
  return{ok:true,iso:new Date(ms).toISOString()};
}

// Literal "changes" before /:state/:shortId so it is not parsed as a state.
app.get(`${P}/v1/churches/changes`,async(c)=>{
  try{
    const sinceRaw=c.req.query("since")||"";
    const parsed=parsePartnerSince(sinceRaw);
    if(!parsed.ok)return c.json({error:parsed.error,changes:[],nextSince:null,hasMore:false},400);
    const limit=Math.min(Math.max(1,parseInt(c.req.query("limit")||"100")||100),500);
    const rows=await queryAuditChangesSince(parsed.iso,limit);
    const changes=rows.map((r)=>({
      churchId:r.church_id as string,
      action:r.action,
      ...(r.field?{field:r.field}:{}),
      at:r.created_at,
    }));
    const nextSince=changes.length?changes[changes.length-1].at:parsed.iso;
    const hasMore=rows.length>=limit;
    c.header("Cache-Control","private, max-age=15");
    return c.json({changes,nextSince,hasMore});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({error:SERVER_ERROR_MSG,changes:[],nextSince:null,hasMore:false},500);}
});

const PARTNER_ACTOR_KEY="partner:harvous";

// Suggest/confirm before /:state/:shortId so literal "suggestions"/"confirm" are not parsed as shortId.
app.get(`${P}/v1/churches/:id/suggestions`,async(c)=>{
  try{
    const id=decodeURIComponent(c.req.param("id")||"");
    if(!id)return c.json({error:"Missing id",fields:{}},400);
    const data=(await kv.get(`suggestions:${id}`))||{submissions:[]};
    const subs=Array.isArray(data.submissions)?data.submissions:[];
    const{fields}=getSuggestionsStatusForChurch(subs);
    return c.json({churchId:id,fields});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({error:SERVER_ERROR_MSG,fields:{}},500);}
});

app.post(`${P}/v1/churches/:id/suggestions`,async(c)=>{
  try{
    const id=decodeURIComponent(c.req.param("id")||"");
    const body=await c.req.json().catch(()=>({}));
    const field=typeof body?.field==="string"?body.field:"";
    const value=body?.value;
    const result=await submitSuggestionCore({
      churchId:id,
      field,
      value,
      actorKey:PARTNER_ACTOR_KEY,
      auditSource:"partner_suggestion",
    });
    if(!result.ok)return c.json({error:result.error},result.status);
    const payload:{success:true;field:string;applied:boolean;needsModeration?:boolean;reviewBy?:"church";consensus?:ReturnType<typeof leanConsensusField>}={
      success:true,
      field:result.field,
      applied:result.applied,
      consensus:leanConsensusField(result.consensus),
    };
    if(result.needsModeration)payload.needsModeration=true;
    if(result.reviewBy)payload.reviewBy=result.reviewBy;
    return c.json(payload);
  }catch(e){return serverError(c,e);}
});

app.post(`${P}/v1/churches/:id/confirm`,async(c)=>{
  try{
    const id=decodeURIComponent(c.req.param("id")||"");
    if(!id)return c.json({error:"Missing id"},400);
    const result=await confirmChurchCore({churchId:id,actorKey:PARTNER_ACTOR_KEY,auditSource:"partner_confirm"});
    if(!result.ok)return c.json({error:result.error},result.status);
    if(result.alreadyConfirmed)return c.json({success:true,alreadyConfirmed:true,totalConfirmations:result.totalConfirmations});
    return c.json({success:true,totalConfirmations:result.totalConfirmations});
  }catch(e){return serverError(c,e);}
});

// Before /:state/:shortId, or "profile" would be read as a shortId.
app.get(`${P}/v1/churches/:id/profile`,async(c)=>{
  try{
    const id=decodeURIComponent(c.req.param("id")||"");
    if(!id)return c.json({church:null,error:"Missing id"},400);
    const found=await findChurchRecordById(id);
    if(!found)return c.json({church:null,error:"Church not found"},404);
    c.header("Cache-Control","private, max-age=300");
    return c.json({church:await buildPartnerChurchProfile(found)});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({church:null,error:SERVER_ERROR_MSG},500);}
});

app.get(`${P}/v1/churches/:state/:shortId`,async(c)=>{
  try{
    const st=normalizePartnerState(c.req.param("state")||"");
    const shortId=(c.req.param("shortId")||"").trim();
    if(!st||!gS(st)||!shortId)return c.json({church:null,error:"Invalid state or shortId"},400);
    const church=await findChurchLeanByStateShortId(st,shortId);
    if(!church)return c.json({church:null,error:"Church not found"},404);
    c.header("Cache-Control","private, max-age=60");
    return c.json({church});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({church:null,error:SERVER_ERROR_MSG},500);}
});

async function getApprovedCorrectionsForState(st:string):Promise<Record<string,Record<string,string>>>{
  const [regular,community]=await Promise.all([kv.getByPrefix(`suggestions:${st}-`),kv.getByPrefix(`suggestions:community-${st}-`)]);
  return approvedCorrectionsFrom([...(Array.isArray(regular)?regular:[]),...(Array.isArray(community)?community:[])]);
}

function approvedCorrectionsFrom(entries:any[]):Record<string,Record<string,string>>{
  const approved:Record<string,Record<string,string>>={};
  for(const entry of entries){
    if(!entry||!Array.isArray(entry.submissions))continue;
    const id=entry.churchId||"";if(!id)continue;
    const con=consensus(entry.submissions);
    const corr:Record<string,string>={};
    // Sensitive fields reach the stored record only through moderator approval. With THR=1 consensus
    // marks every single vote approved, so without this filter they'd show on the map and in R2 unreviewed.
    for(const[f,d]of Object.entries(con)){if(!SENSITIVE_FIELDS.includes(f)&&(d as any).approved&&(d as any).value!==null)corr[f]=(d as any).value;}
    if(Object.keys(corr).length)approved[id]=corr;
  }
  return approved;
}

function mergeCorrectionsIntoChurches(churches:any[],corrections:Record<string,Record<string,string>>):void{
  for(const ch of churches){
    const corr=corrections[ch.id];if(!corr)continue;
    for(const[f,v]of Object.entries(corr)){
      if(f==="attendance"){(ch as any).attendance=parseInt(v)||(ch as any).attendance;}
      else if(f==="languages"||f==="ministries"){(ch as any)[f]=String(v).split(",").map((s:string)=>s.trim()).filter(Boolean);}
      else if(f==="address"){
        const p=parseAddressValue(v,(ch as any).state||regionFromChurchId(ch.id)||"");
        if(p){(ch as any).address=p.address;if(p.city)(ch as any).city=p.city;(ch as any).state=p.state;if(p.lat!=null&&p.lng!=null){(ch as any).lat=p.lat;(ch as any).lng=p.lng;}}
      }
      else if(f==="phone"){(ch as any).phone=normalizePhone(String(v),regionCountry((ch as any).state||regionFromChurchId(ch.id)||""))||undefined;}
      else if(f==="homeCampusId"){(ch as any).homeCampusId=(String(v).trim()||undefined);}
      else{(ch as any)[f]=v;}
    }
  }
}

/** `TX-123` -> `TX-`, `CA-ON-123` -> `CA-ON-`, `community-TX-17…` -> `community-TX-`. Null for other shapes. */
function churchIdPrefix(id:string):string|null{
  return id.match(/^(?:[A-Za-z][A-Za-z0-9]*-)+?(?=\d)/)?.[0]??null;
}

/**
 * Few churches have a Google record, so read the records that exist under the region's id prefixes.
 * Asking for one key per church cost about 170 D1 queries per Texas read, nearly all of them misses.
 */
async function getGoogleEnrichmentsForChurches(churches:any[]):Promise<Record<string,GoogleEnrichment>>{
  const ids=new Set<string>(churches.map((c:any)=>c?.id).filter((id:unknown):id is string=>typeof id==="string"&&!!id));
  const prefixes=new Set<string>(),unprefixed:string[]=[];
  for(const id of ids){const p=churchIdPrefix(id);if(p)prefixes.add(p);else unprefixed.push(id);}
  const lists=await Promise.all([
    ...[...prefixes].map((p)=>kv.getByPrefix(googleEnrichmentKey(p))),
    ...(unprefixed.length?[kv.mget(unprefixed.map(googleEnrichmentKey))]:[]),
  ]);
  const out:Record<string,GoogleEnrichment>={};
  for(const v of lists.flat() as (GoogleEnrichment|null)[]){
    if(v&&typeof v==="object"&&v.placeId&&v.confidence==="high"&&ids.has(v.churchId))out[v.churchId]=v;
  }
  return out;
}

/** Corrections first, then Google fill-empty overlay (never overwrites community or existing fields). */
async function applyCorrectionsAndGoogleEnrichment(churches:any[],st:string):Promise<Record<string,Record<string,string>>>{
  const corrections=await getApprovedCorrectionsForState(st);
  mergeCorrectionsIntoChurches(churches,corrections);
  try{
    const enrichments=await getGoogleEnrichmentsForChurches(churches);
    mergeGoogleEnrichmentsIntoChurches(churches,enrichments,corrections);
  }catch(e){console.log(`Google enrichment merge skipped for ${st}: ${e}`);}
  return corrections;
}

/** The same overlay for one church: two key reads instead of the whole region's. */
async function applyOverlaysToChurch(church:any):Promise<void>{
  const corrections=approvedCorrectionsFrom([await kv.get(`suggestions:${church.id}`)]);
  mergeCorrectionsIntoChurches([church],corrections);
  try{
    const enrichment=await kv.get(googleEnrichmentKey(church.id)) as GoogleEnrichment|undefined;
    if(enrichment?.placeId)mergeGoogleEnrichmentsIntoChurches([church],{[church.id]:enrichment},corrections);
  }catch(e){console.log(`Google enrichment merge skipped for ${church.id}: ${e}`);}
}

// Parse state from church id (e.g. "TX-123" -> "TX", "community-CA-xxx" -> "CA")
// Parse region abbrev from church id (US: TX-123; intl: CA-PE-123 / IE-IECO-99)
function stateFromChurchId(id:string):string|null{
  return regionFromChurchId(id);
}

async function findChurchLeanByStateShortId(st:string,segment:string):Promise<LeanChurchRef|null>{
  const realSt=normalizePartnerState(st);
  if(!segment||!gS(realSt))return null;
  let ch=await getChurches(realSt);
  if(!ch||!Array.isArray(ch)||!ch.length){
    if(realSt==="MD"){const dc=await getChurches("DC","US");if(Array.isArray(dc)&&dc.length)ch=dc.map((x:any)=>({...x,state:"MD"}));}
  }else if(realSt==="MD"){
    try{const dc=await getChurches("DC","US");if(Array.isArray(dc)&&dc.length){const ids=new Set(ch.map((c:any)=>c.id));for(const x of dc)if(!ids.has(x.id))ch.push({...x,state:"MD"});}}catch(_){}
  }
  if(!ch||!Array.isArray(ch)||!ch.length)return null;
  // Partner resolve reads KV only (no suggestion overlay). Sensitive consensus must not appear until moderator apply.
  const withShort=addShortIdsUnique(ch,realSt);
  const statePrefix=`${realSt}-`;
  const church=withShort.find((c:any)=>{
    if(c.id===segment)return true;
    if(c.shortId!=null&&String(c.shortId)===segment)return true;
    if(statePrefix&&c.id.startsWith(statePrefix)){const num=c.id.slice(statePrefix.length);if(/^\d+$/.test(num)&&(num===segment||(num.length>=8?num.slice(0,8):num.padStart(8,"0"))===segment))return true;}
    return false;
  });
  if(!church)return null;
  return toLeanChurchRef(church,realSt,false);
}

/**
 * The stored record for an HMC id, with the region it was found in and that region's full list
 * (partner profile reads campuses out of it). KV only — no pending-suggestion overlay, same as
 * every partner resolve.
 */
async function findChurchRecordById(id:string):Promise<{church:any;st:string;list:any[]}|null>{
  const decoded=decodeURIComponent(id);
  const parsed=stateFromChurchId(decoded);
  const st=parsed?normalizePartnerState(parsed):null;
  let triedSt:string|null=null;
  if(st&&gS(st)){
    let ch=await getChurchesCached(st);
    if(st==="MD"){
      ch=Array.isArray(ch)?ch:[];
      // Copy before merging DC: ch is a shared cached array.
      try{const dc=await getChurchesCached("DC","US");if(Array.isArray(dc)&&dc.length){const ids=new Set(ch.map((c:any)=>c.id));ch=ch.concat(dc.filter((x:any)=>!ids.has(x.id)).map((x:any)=>({...x,state:"MD"})));}}catch(_){}
    }
    if(Array.isArray(ch)&&ch.length){
      // Assign short ids across the full list (uniqueness), but only when the id is present.
      if(ch.some((c:any)=>c.id===decoded)){
        const withShort=addShortIdsUnique(ch,st);
        const church=withShort.find((c:any)=>c.id===decoded);
        if(church)return{church,st,list:withShort};
      }
      // Parsed state was authoritative and loaded: don't re-read it in the fallback scan.
      triedSt=st;
    }
  }
  // Fallback: scan populated states (rare / legacy ids)
  const meta=await getMeta();
  const sc:Record<string,number>={...(meta?.stateCounts||{})};
  for(const s of Object.keys(sc)){
    const parsedKey=parseMetaCountKey(s);
    const realSt=normalizePartnerState(parsedKey.abbrev);
    if(st&&realSt!==st)continue;
    if(triedSt&&realSt===triedSt&&parsedKey.cc===regionCountry(triedSt))continue;
    const ch=await getChurchesCached(realSt,parsedKey.cc);
    if(!Array.isArray(ch)||!ch.length)continue;
    if(!ch.some((c:any)=>c.id===decoded))continue;
    const withShort=addShortIdsUnique(ch,realSt);
    const found=withShort.find((c:any)=>c.id===decoded);
    if(found)return{church:found,st:realSt,list:withShort};
  }
  return null;
}

async function findChurchLeanById(id:string):Promise<LeanChurchRef|null>{
  const found=await findChurchRecordById(id);
  return found?toLeanChurchRef(found.church,found.st,false):null;
}

/**
 * Partner profile: the lean ref plus the listing fields a partner shows a member — service
 * times (raw and structured), contact, ministries, languages, campus links. Lean refs stay lean
 * (search, by-id); this is the one richer read, fetched per church rather than per search hit.
 * Every optional field is null when HMC has nothing, so "not collected" and "empty" read alike.
 */
type PartnerChurchProfile=LeanChurchRef&{
  serviceTimes:{raw:string;slots:ServiceTimeSlot[];parsed:boolean}|null;
  website:string|null;
  phone:string|null;
  email:string|null;
  pastorName:string|null;
  languages:string[];
  ministries:string[];
  attendanceEstimate:number|null;
  homeCampus:{id:string;name:string;state:string;shortId:string}|null;
  campuses:{id:string;name:string;shortId:string}[];
  listingStatus:string|null;
  /** True when the church verified its listed inbox; its edits go live and others' wait for it. */
  claimed:boolean;
};

const strOrNull=(v:unknown):string|null=>typeof v==="string"&&v.trim()?v.trim():null;
const strList=(v:unknown):string[]=>Array.isArray(v)?v.filter((x)=>typeof x==="string"&&x.trim()).map((x)=>x.trim()):(typeof v==="string"&&v.trim()?v.split(",").map((x)=>x.trim()).filter(Boolean):[]);

async function buildPartnerChurchProfile(found:{church:any;st:string;list:any[]}):Promise<PartnerChurchProfile>{
  const{church,st,list}=found;
  const lean=toLeanChurchRef(church,st,false);
  const rawSvc=typeof church.serviceTimes==="string"?church.serviceTimes.trim():"";
  let serviceTimes:PartnerChurchProfile["serviceTimes"]=null;
  if(!isServiceTimesMissing(rawSvc)){
    const slots=parseServiceTimesToSlots(rawSvc);
    serviceTimes={raw:rawSvc,slots,parsed:slots.length>0};
  }
  let homeCampus:PartnerChurchProfile["homeCampus"]=null;
  const hid=typeof church.homeCampusId==="string"?church.homeCampusId:"";
  if(hid){
    const sameRegion=list.find((c:any)=>c.id===hid);
    if(sameRegion)homeCampus={id:sameRegion.id,name:sameRegion.name||"Unknown",state:st,shortId:toShortId(sameRegion.id,st,sameRegion.shortId)};
    else{const probe=[{homeCampusId:hid}];await resolveHomeCampus(probe,st);homeCampus=(probe[0] as any).homeCampus??null;}
  }
  // v1: campuses in the same region only — the region list is already in memory; a cross-region
  // reverse lookup would mean scanning every region per request.
  const campuses=list
    .filter((c:any)=>c.homeCampusId===church.id&&c.id!==church.id)
    .map((c:any)=>({id:c.id,name:c.name||"Unknown",shortId:toShortId(c.id,st,c.shortId)}));
  return{
    ...lean,
    serviceTimes,
    website:strOrNull(church.website),
    phone:strOrNull(church.phone),
    email:strOrNull(church.email),
    pastorName:strOrNull(church.pastorName),
    languages:strList(church.languages),
    ministries:strList(church.ministries),
    attendanceEstimate:typeof church.attendance==="number"&&church.attendance>0?church.attendance:null,
    homeCampus,
    campuses,
    listingStatus:strOrNull(church.listingStatus),
    claimed:(await claimState(church)).claimed,
  };
}

// Resolve homeCampus summary when homeCampusId points to another state
async function resolveHomeCampus(churches:any[],currentState:string):Promise<void>{
  const meta=await getMeta();const stateCounts=meta?.stateCounts||{};
  for(const ch of churches){
    const hid=(ch as any).homeCampusId;if(!hid||typeof hid!=="string")continue;
    const otherSt=stateFromChurchId(hid);if(!otherSt||otherSt===currentState)continue;
    if(!getCount(stateCounts,otherSt))continue;
    const otherCh=await getChurchesCached(otherSt);if(!Array.isArray(otherCh))continue;
    const main=otherCh.find((c:any)=>c.id===hid);if(!main){continue;}
    const shortId=toShortId(main.id,main.state||otherSt,main.shortId);
    (ch as any).homeCampus={id:main.id,name:main.name||"Unknown",state:otherSt,shortId};
  }
}

// ── Review stats (must be before /churches/:state so "review-stats" is not matched as state) ──
const TIER1_SVC_EMPTY=["","unknown","other","see website","tbd","n/a","na","pending","to be determined"];
function isServiceTimesMissing(v:string|undefined):boolean{if(!v)return true;const n=v.trim().toLowerCase();return TIER1_SVC_EMPTY.includes(n);}
function isAddressMeaningful(addr:string|undefined,city:string,state:string):boolean{
  if(!addr||!addr.trim())return false;
  const a=addr.trim();if(a.length<5)return false;
  const c=(city||"").trim().toLowerCase(),s=(state||"").trim().toLowerCase(),an=a.toLowerCase();
  if(c&&an===c)return false;
  const cs=[c,s].filter(Boolean).join(", ");
  if(cs&&an===cs)return false;
  return true;
}
function hasEmailField(ch:any):boolean{return!!(ch.email||"").trim();}
function hasNameField(ch:any):boolean{return!!(ch.name||"").trim();}
/** Complete = name + meaningful street address. Contact fields tracked but do not gate review. */
function churchNeedsReview(ch:any):{needsReview:boolean;missingName:boolean;missingAddress:boolean;missingWebsite:boolean;missingPhone:boolean;missingEmail:boolean}{
  const missingName=!hasNameField(ch);
  const missingAddress=!isAddressMeaningful(ch.address,ch.city||"",ch.state||"");
  const missingWebsite=!hasWebsiteField(ch);
  const missingPhone=!hasPhoneField(ch);
  const missingEmail=!hasEmailField(ch);
  return{needsReview:missingName||missingAddress,missingName,missingAddress,missingWebsite,missingPhone,missingEmail};
}

const REVIEW_STATS_CACHE_KEY="churches:review-stats";
const REVIEW_STATS_COUNTRY_CODES=["US","CA","GB","IE","FR","DE","NL","BE","ES","IT","PT","AT","CH","SE","NO","DK","FI","PL","AU"] as const;
/** Bump when needs-review criteria change so cached per-state stats recompute. */
const REVIEW_STATS_CRITERIA_V=3;
type StateReviewStats={total:number;needsReview:number;missingAddress:number;missingWebsite:number;missingPhone:number;missingEmail:number;v?:number};
const EMPTY_STATE_REVIEW_STATS:StateReviewStats={total:0,needsReview:0,missingAddress:0,missingWebsite:0,missingPhone:0,missingEmail:0,v:REVIEW_STATS_CRITERIA_V};

function reviewStatsForChurches(ch:any[],_st:string):StateReviewStats{
  if(!Array.isArray(ch)||!ch.length)return EMPTY_STATE_REVIEW_STATS;
  let need=0,ma=0,mw=0,mp=0,me=0;
  for(const church of ch){
    const r=churchNeedsReview(church);
    if(r.needsReview)need++;
    if(r.missingAddress)ma++;
    if(r.missingWebsite)mw++;
    if(r.missingPhone)mp++;
    if(r.missingEmail)me++;
  }
  return{total:ch.length,needsReview:need,missingAddress:ma,missingWebsite:mw,missingPhone:mp,missingEmail:me,v:REVIEW_STATS_CRITERIA_V};
}
async function persistStateReviewStats(st:string,ch:any[],cc="US"):Promise<void>{
  try{await setReviewStatsState(st,reviewStatsForChurches(ch,st),cc);}catch(_){}
}

/** Recompute one state's review stats with corrections + Places overlay (post-enrich). */
async function persistStateReviewStatsWithOverlays(st:string,ch:any[],cc="US"):Promise<void>{
  try{
    const copy=(Array.isArray(ch)?ch:[]).map((x:any)=>({...x}));
    if(copy.length)await applyCorrectionsAndGoogleEnrichment(copy,st);
    await setReviewStatsState(st,reviewStatsForChurches(copy,st),cc);
  }catch(_){}
}
/** Soft-invalidate aggregates: keep the payload for stale-while-revalidate so the
 * UI never cold-blocks on WORLD/US recompute after enrich/populate writes. */
async function invalidateReviewStatsCache():Promise<void>{
  try{
    const keys=[
      REVIEW_STATS_CACHE_KEY,
      ...REVIEW_STATS_COUNTRY_CODES.map((cc)=>`${REVIEW_STATS_CACHE_KEY}:${cc}`),
      `${REVIEW_STATS_CACHE_KEY}:WORLD`,
    ];
    await Promise.all(keys.map(async(key)=>{
      try{
        const cached=await kv.get(key);
        if(cached&&typeof cached==="object"&&cached.states!=null){
          await kv.set(key,{...cached,_cachedAt:0});
        }else{
          await kv.del(key);
        }
      }catch(_){try{await kv.del(key);}catch(__){}}
    }));
  }catch(_){}
}
function stripReviewStatsCache(cached:any){const{_cachedAt,...clean}=cached;return clean;}
function reviewStatsCacheKey(cc:string){return `${REVIEW_STATS_CACHE_KEY}:${cc}:v${REVIEW_STATS_CRITERIA_V}`;}

function churchesFromSidx(idx:any[],st:string):any[]{return idx.map((c:any)=>({name:c.n||"",address:c.ad,city:c.c||"",state:st,website:"w" in c?c.w:"",phone:"p" in c?c.p:"",email:"e" in c?c.e:"",serviceTimes:"st" in c?c.st:"",denomination:c.d}));}

async function computeStateReviewStats(st:string,cc="US"):Promise<StateReviewStats>{
  const country=String(cc||"US").toUpperCase();
  const idx=await getSidx(st,country);
  // New sidx rows include phone (`p`) / email (`e`). Until reindexed, load full churches.
  const sidxHasContact=Array.isArray(idx)&&idx.length>0&&idx.some((c:any)=>c&&typeof c==="object"&&("p" in c||"e" in c));
  if(sidxHasContact){
    const stats=reviewStatsForChurches(churchesFromSidx(idx,st),st);
    try{await setReviewStatsState(st,stats,country);}catch(_){}
    return stats;
  }
  const ch=await getChurches(st,country);
  if(Array.isArray(ch)&&ch.length){
    const stats=reviewStatsForChurches(ch,st);
    await persistStateReviewStats(st,ch,country);
    return stats;
  }
  if(Array.isArray(idx)&&idx.length){
    const stats=reviewStatsForChurches(churchesFromSidx(idx,st),st);
    try{await setReviewStatsState(st,stats,country);}catch(_){}
    return stats;
  }
  return EMPTY_STATE_REVIEW_STATS;
}

async function computeReviewStats(cc="US"):Promise<{states:Record<string,StateReviewStats>;totalChurches:number;totalNeedsReview:number;percentage:number;missingAddress:number;missingWebsite:number;missingPhone:number;missingEmail:number}>{
  const country=String(cc||"US").toUpperCase();
  // World rollup: one entry per country (keyed by ISO CC) for the world review modal.
  // Prefer each country's rollup cache so WORLD doesn't re-walk every region when
  // US/CA/… were already computed (cold WORLD was ~60–90s otherwise).
  if(country==="WORLD"||country==="ALL"){
    const states:Record<string,StateReviewStats>={};
    let totalChurches=0,totalNeedsReview=0,missingAddress=0,missingWebsite=0,missingPhone=0,missingEmail=0;
    const countryKeys=REVIEW_STATS_COUNTRY_CODES.map((code)=>reviewStatsCacheKey(code));
    const countryCached=await kv.mget(countryKeys);
    for(let i=0;i<REVIEW_STATS_COUNTRY_CODES.length;i++){
      const code=REVIEW_STATS_COUNTRY_CODES[i];
      const cached=countryCached[i];
      const fromCache=cached&&typeof cached==="object"&&cached.states&&cached.totalChurches!=null
        ?stripReviewStatsCache(cached)
        :null;
      const r=fromCache??await computeReviewStats(code);
      if(!fromCache&&r.totalChurches){
        try{await kv.set(reviewStatsCacheKey(code),{...r,_cachedAt:Date.now()});}catch(_){}
      }
      if(!r.totalChurches)continue;
      states[code]={
        total:r.totalChurches,
        needsReview:r.totalNeedsReview,
        missingAddress:r.missingAddress,
        missingWebsite:r.missingWebsite,
        missingPhone:r.missingPhone,
        missingEmail:r.missingEmail,
      };
      totalChurches+=r.totalChurches;
      totalNeedsReview+=r.totalNeedsReview;
      missingAddress+=r.missingAddress;
      missingWebsite+=r.missingWebsite;
      missingPhone+=r.missingPhone;
      missingEmail+=r.missingEmail;
    }
    const percentage=totalChurches>0?Math.round((totalNeedsReview/totalChurches)*1000)/10:0;
    return {states,totalChurches,totalNeedsReview,percentage,missingAddress,missingWebsite,missingPhone,missingEmail};
  }
  const meta=await getMeta();const sc:Record<string,number>={...(meta?.stateCounts||{})};
  let populated=listPopulated(sc).filter(p=>p.cc===country);
  if(country==="US"&&populated.some(p=>p.abbrev==="DC")){
    populated=populated.filter(p=>p.abbrev!=="DC");
    if(!populated.some(p=>p.abbrev==="MD"))populated.push({cc:"US",abbrev:"MD"});
  }
  if(!populated.length)return {states:{},totalChurches:0,totalNeedsReview:0,percentage:0,missingAddress:0,missingWebsite:0,missingPhone:0,missingEmail:0};
  const states:Record<string,StateReviewStats>={};
  let totalChurches=0,totalNeedsReview=0,missingAddress=0,missingWebsite=0,missingPhone=0,missingEmail=0;
  const BATCH=20;
  for(let i=0;i<populated.length;i+=BATCH){
    const batch=populated.slice(i,i+BATCH);
    const values=await kv.mget(batch.map(p=>reviewStatsStateKey(p.cc,p.abbrev)));
    for(let j=0;j<batch.length;j++){
      const st=batch[j].abbrev;
      const cached=values[j];
      // Recompute when criteria version mismatches (or legacy cache without v).
      const data=cached&&typeof cached==="object"&&cached.total!=null&&(cached as any).v===REVIEW_STATS_CRITERIA_V
        ?(cached as StateReviewStats)
        :await computeStateReviewStats(st,country);
      states[st]=data;
      totalChurches+=data.total;totalNeedsReview+=data.needsReview;missingAddress+=data.missingAddress;missingWebsite+=data.missingWebsite;missingPhone+=data.missingPhone;missingEmail+=data.missingEmail;
    }
  }
  const percentage=totalChurches>0?Math.round((totalNeedsReview/totalChurches)*1000)/10:0;
  return {states,totalChurches,totalNeedsReview,percentage,missingAddress,missingWebsite,missingPhone,missingEmail};
}

const REVIEW_STATS_TTL=30*60_000; // 30 minutes
const REVIEW_STATS_INLINE_WAIT_MS=8_000;
const EMPTY_REVIEW_STATS={states:{},totalChurches:0,totalNeedsReview:0,percentage:0,missingAddress:0,missingWebsite:0,missingPhone:0,missingEmail:0};
// One recompute per country per isolate: concurrent stale/cold requests share it
// instead of each kicking off a full scan.
const reviewStatsInFlight=new Map<string,Promise<Awaited<ReturnType<typeof computeReviewStats>>>>();
function refreshReviewStats(cc:string){
  let p=reviewStatsInFlight.get(cc);
  if(!p){
    p=computeReviewStats(cc).then(async(result)=>{
      try{await kv.set(reviewStatsCacheKey(cc),{...result,_cachedAt:Date.now()});}catch(_){}
      return result;
    }).finally(()=>{reviewStatsInFlight.delete(cc);});
    reviewStatsInFlight.set(cc,p);
    // Keep the isolate alive for the recompute after the response is sent.
    waitUntil(p);
  }
  return p;
}
app.get(`${P}/churches/review-stats`,async(c)=>{
  const cc=String(c.req.query("country")||"US").toUpperCase();
  try{
    const cacheKey=reviewStatsCacheKey(cc);
    const cached=await kv.get(cacheKey);
    const hasCache=cached&&typeof cached==="object"&&cached.states&&cached.totalChurches!=null;
    // Treat missing/0 _cachedAt as stale (soft-invalidated) but still serveable.
    const fresh=hasCache&&typeof cached._cachedAt==="number"&&cached._cachedAt>0&&Date.now()-cached._cachedAt<REVIEW_STATS_TTL;
    if(fresh)return c.json(stripReviewStatsCache(cached));
    const refresh=refreshReviewStats(cc);
    if(hasCache){
      refresh.catch((e)=>console.log(`review-stats background refresh failed for ${cc}: ${e}`));
      return c.json(stripReviewStatsCache(cached));
    }
    // Cold cache: wait briefly, otherwise return an empty payload while the compute finishes.
    const timeout=new Promise<null>((r)=>setTimeout(()=>r(null),REVIEW_STATS_INLINE_WAIT_MS));
    const result=await Promise.race([refresh,timeout]);
    if(result)return c.json(result);
    refresh.catch((e)=>console.log(`review-stats compute failed for ${cc}: ${e}`));
    return c.json({...EMPTY_REVIEW_STATS,pending:true});
  }catch(e){
    console.log(`review-stats failed for ${cc}: ${e}`);
    return c.json({...EMPTY_REVIEW_STATS,pending:true});
  }
});

// ── Special reports ──
type SpecialReportEaster2026Church={
  id:string;
  shortId:string;
  name:string;
  city:string;
  state:string;
  attendance:number;
  denomination:string;
  serviceTimes:string;
  ministries?:string[];
  address?:string;
  website?:string;
  lat?:number;
  lng?:number;
  lastVerified?:number;
};

type SpecialReportEaster2026Response={
  slug:"easter-2026";
  title:string;
  generatedAt:string;
  totalChurches:number;
  churchesWithServiceTimes:number;
  churches:SpecialReportEaster2026Church[];
};

const SPECIAL_EASTER_2026_CACHE_KEY="special-report:easter-2026:v1";
const SPECIAL_EASTER_2026_TTL=10*60_000; // 10 minutes
app.get(`${P}/special-report/easter-2026`,async(c)=>{
  try{
    const cached=await kv.get(SPECIAL_EASTER_2026_CACHE_KEY);
    if(cached&&typeof cached==="object"&&Array.isArray(cached.churches)&&cached._cachedAt){
      if(Date.now()-cached._cachedAt<SPECIAL_EASTER_2026_TTL){
        const{_cachedAt,...clean}=cached;
        return c.json(clean);
      }
    }

    const meta=await getMeta();
    const sc:Record<string,number>={...(meta?.stateCounts||{})};
    const states=listPopulated(sc).filter(p=>p.cc==="US").map(p=>p.abbrev);
    const generatedAt=new Date().toISOString();
    const title="Easter 2026: Churches with service times";

    const churches:SpecialReportEaster2026Church[]=[];
    let totalChurches=0;
    let churchesWithServiceTimes=0;

    const BATCH=10;
    for(let i=0;i<states.length;i+=BATCH){
      const batch=states.slice(i,i+BATCH);
      const keys=batch.map((st)=>churchesKey(regionCountry(st),st));
      const values=await kv.mget(keys);
      for(let j=0;j<batch.length;j++){
        const st=batch[j];
        const ch:any[]=values[j];
        if(!Array.isArray(ch)||!ch.length)continue;
        totalChurches+=ch.length;
        for(const c of ch){
          const svc=typeof c?.serviceTimes==="string"?c.serviceTimes:"";
          if(isServiceTimesMissing(svc))continue;
          churchesWithServiceTimes++;
          const sid=toShortId(String(c.id||""),String(c.state||st),c.shortId);
          churches.push({
            id:String(c.id||""),
            shortId:sid,
            name:String(c.name||"Unknown"),
            city:String(c.city||""),
            state:String((c.state||st)||"").toUpperCase().slice(0,2),
            attendance:Number(c.attendance)||0,
            denomination:String(c.denomination||"Unknown"),
            serviceTimes:String(svc),
            ministries:Array.isArray(c.ministries)?c.ministries.map((m:any)=>String(m)).filter(Boolean):undefined,
            address:typeof c.address==="string"&&c.address.trim()?c.address.trim():undefined,
            website:typeof c.website==="string"&&c.website.trim()?c.website.trim():undefined,
            lat:typeof c.lat==="number"?c.lat:undefined,
            lng:typeof c.lng==="number"?c.lng:undefined,
            lastVerified:typeof c.lastVerified==="number"?c.lastVerified:undefined,
          });
        }
      }
    }

    const result:SpecialReportEaster2026Response={
      slug:"easter-2026",
      title,
      generatedAt,
      totalChurches,
      churchesWithServiceTimes,
      churches,
    };
    try{await kv.set(SPECIAL_EASTER_2026_CACHE_KEY,{...result,_cachedAt:Date.now()});}catch(_){}
    return c.json(result);
  }catch(e){
    return serverError(c,e);
  }
});

// Lookup single church by state + shortId (must be before /churches/:state so :state/church/:shortId matches first)
app.get(`${P}/churches/:state/church/:shortId`,async(c)=>{
  try{
    const st=c.req.param("state").toUpperCase(),segment=(c.req.param("shortId")||"").trim();
    if(!segment||!gS(st))return c.json({error:"Invalid state or shortId"},400);
    let ch=await getChurches(st);
    if(!ch||!Array.isArray(ch)||!ch.length)return c.json({church:null,error:"No data for state"},404);
    const withShort=addShortIdsUnique(ch,st);
    const statePrefix=`${st}-`;
    const church=withShort.find((c:any)=>{
      if(c.id===segment)return true;
      if(c.shortId!= null&&String(c.shortId)===segment)return true;
      if(statePrefix&&c.id.startsWith(statePrefix)){const num=c.id.slice(statePrefix.length);if(/^\d+$/.test(num)&&(num===segment||(num.length>=8?num.slice(0,8):num.padStart(8,"0"))===segment))return true;}
      return false;
    });
    if(!church)return c.json({church:null,error:"Church not found"},404);
    // Overlay only this church. Every church page and crawler visit lands here.
    await applyOverlaysToChurch(church);
    return c.json({church,state:{abbrev:gS(st).a,name:gS(st).n,lat:gS(st).la,lng:gS(st).lo}});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({church:null,error:SERVER_ERROR_MSG},500);}
});

// Body of GET /churches/:state (stored list plus corrections, enrichment, calibration and
// home campuses); also published to R2 as churches/{REGION}.json. Returns null for unknown regions.
async function buildRegionPayload(st:string):Promise<any|null>{
  const info=gS(st);
  if(!info)return null;
  const state={abbrev:info.a,name:info.n,lat:info.la,lng:info.lo};
  let ch=await getChurches(st);
  if(!ch||!Array.isArray(ch)||!ch.length)return{churches:[],state,fromCache:false,message:`No data for ${info.n}. POST /churches/populate/${st} to fetch.`};
  if(st==="MD"){try{const dc=await getChurches("DC","US");if(Array.isArray(dc)&&dc.length){const ids=new Set(ch.map((c:any)=>c.id));for(const x of dc)if(!ids.has(x.id))ch.push({...x,state:"MD"});}}catch(_){}}
  await applyCorrectionsAndGoogleEnrichment(ch,st);
  const withShort=addShortIdsUnique(ch,st);
  let cal=await kv.get(`calibration:${st}`);
  if(!cal||!cal.medians){cal=await computeCalibrationForState(st,ch);try{await kv.set(`calibration:${st}`,cal);}catch(_){}}
  if(Object.keys(cal.medians||{}).length)applyCalibrationToChurches(withShort,cal);
  await resolveHomeCampus(withShort,st);
  const decorated=await decorateClaims(withShort);
  return{churches:decorated,state,count:decorated.length,fromCache:true};
}

app.get(`${P}/churches/:state`,async(c)=>{
  try{
    const st=c.req.param("state").toUpperCase();
    const body=await buildRegionPayload(st);
    if(!body)return c.json({error:`Unknown state: ${st}`},400);
    return c.json(body);
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({churches:[],error:SERVER_ERROR_MSG},500);}
});

/**
 * Everything that turns a freshly fetched church list into stored state:
 * attendance enrichment, community-submission merge, user-field preservation,
 * short ids, index, meta and audit.
 *
 * Shared by the one-shot populate route and the resumable cell flow so the two
 * cannot drift — the community merge and user-field preservation in particular
 * are subtle enough that a second copy would eventually diverge.
 */
async function finalizePopulate(st:string,ch:any[],ex:any,force:boolean){
  // ARDA medians and Census state-scaling are US datasets. refARDA only skips
  // denominations missing from its table, and that table holds Catholic,
  // Lutheran and Baptist — so left on, it blends US norms (ARDA Catholic ~849)
  // into a Prince Edward Island parish. Confirmed on the first PEI ingest,
  // which reported 56 churches "ardaEnriched" before this gate.
  // Non-US regions use the building-footprint estimate alone.
  const isUS=!INTL_REGIONS[st.toUpperCase()];
  const ardaEnriched=isUS?enrichARDA(ch):0;
  if(isUS)applyStateScaling(ch,st);
  // Preserve community-submitted churches from pending store
  const pending=await getPending(st);
  let communityPreserved=0;
  if(pending&&Array.isArray(pending.churches)){
    const osmIds=new Set(ch.map((x:any)=>x.id));
    const existingShortIds=new Set(ch.map((x:any)=>x.shortId).filter(Boolean));
    for(const pc of pending.churches){
      if(pc.approved&&pc.id?.startsWith("community-")&&!osmIds.has(pc.id)){
        let sid=pc.shortId;
        if(!sid){do{sid=Math.floor(10000000+Math.random()*90000000).toString();}while(existingShortIds.has(sid));}
        existingShortIds.add(sid);
        const churchForMain={id:pc.id,shortId:sid,name:pc.name,address:pc.address||"",city:pc.city||"",state:st,lat:pc.lat,lng:pc.lng,denomination:pc.denomination||"Unknown",attendance:pc.attendance||50,website:pc.website||"",serviceTimes:pc.serviceTimes,languages:pc.languages,ministries:pc.ministries,pastorName:pc.pastorName,phone:pc.phone,email:pc.email,lastVerified:pc.submittedAt||Date.now()};
        ch.push(churchForMain);communityPreserved++;
      }
    }
  }
  if(force&&Array.isArray(ex)&&ex.length)mergeUserFieldsFromExisting(ex,ch);
  const chWithShort=addShortIdsUnique(ch,st);
  await setChurches(st,chWithShort,undefined,ex);await writeIdx(st,chWithShort);
  void recordChurchAudit({state:st,action:"state_populated",old_value:Array.isArray(ex)?{churchCount:ex.length}:undefined,new_value:{churchCount:ch.length},source:"populate",actor_type:"system"});
  const meta=(await getMeta(false))||{stateCounts:{}};meta.stateCounts=meta.stateCounts||{};setCount(meta.stateCounts,st,ch.length);meta.lastUpdated=new Date().toISOString();await kv.set("churches:meta",meta);invalidateMetaCache();
  await invalidateReviewStatsCache();
  return{count:ch.length,communityPreserved,ardaEnriched};
}

// ── Resumable populate ──
// Supabase kills a function at 150s. Texas already takes ~114s in one shot, so
// any region needing deeper splitting cannot finish — and no country rollout is
// possible on a route that must complete in a single request. These two routes
// move the recursion out to a caller that has no time limit: it fetches one
// bbox cell per request, accumulating into a staging key, then finalises once.
// The live `churches:{ST}` value is untouched until finalise, so readers never
// see a half-populated state.
const STAGE=(st:string)=>`populate:staging:${st}`;

// Unauthenticated populate guard (see the populate route). 2000 matches the
// truncation check in useChurchMapData; 160s outlives Supabase's 150s kill so
// a crashed run releases the in-flight lock on its own.
const POPULATE_LOCK=(st:string)=>`populate:lock:${st}`;
const POPULATE_TRUNCATED_COUNT=2000;
const POPULATE_INFLIGHT_MS=160*1000;
const POPULATE_COOLDOWN_MS=30*60*1000;

function parseBbox(s:string|undefined):[number,number,number,number]|null{
  if(!s)return null;
  const p=s.split(",").map(Number);
  if(p.length!==4||p.some(n=>!Number.isFinite(n)))return null;
  const[so,w,n,e]=p;
  if(so>=n||w>=e)return null;
  return[so,w,n,e];
}

app.post(`${P}/churches/populate-cell/:state`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    const st=c.req.param("state").toUpperCase(),info=gS(st);
    if(!info)return c.json({error:`Unknown state: ${st}`},400);
    const bbox=parseBbox(c.req.query("bbox"));
    if(!bbox)return c.json({error:"bbox required as s,w,n,e"},400);
    if(c.req.query("reset")==="true")await kv.set(STAGE(st),[]);

    const els=await ovpForRegion(st,bbox);
    // Report truncation rather than acting on it: the caller owns the splitting
    // decision, so one cell is always exactly one Overpass query.
    const truncated=els.length>=OVP_TRUNCATION_SUSPECT;
    let added=0,total=0;
    if(!truncated){
      const staged=(await kv.get(STAGE(st)))||[];
      const seen=new Set(staged.map((x:any)=>x.id));
      for(const ch of parse(els,st)){if(!seen.has(ch.id)){seen.add(ch.id);staged.push(ch);added++;}}
      await kv.set(STAGE(st),staged);
      total=staged.length;
    }
    return c.json({fetched:els.length,truncated,added,staged:total});
  }catch(e){console.log(`populate-cell error:${e}`);return serverError(c,e);}
});

app.post(`${P}/churches/populate-finalize/:state`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    const st=c.req.param("state").toUpperCase(),info=gS(st);
    if(!info)return c.json({error:`Unknown state: ${st}`},400);
    const staged=await kv.get(STAGE(st));
    if(!Array.isArray(staged)||!staged.length)return c.json({error:`No staged churches for ${st}. Run populate-cell first.`},400);
    const ex=await getChurches(st);
    const r=await finalizePopulate(st,staged,ex,true);
    await kv.del(STAGE(st));
    return c.json({message:`Populated ${r.count} churches for ${info.n}`,count:r.count,communityPreserved:r.communityPreserved,ardaEnriched:r.ardaEnriched});
  }catch(e){console.log(`populate-finalize error:${e}`);return serverError(c,e);}
});

app.post(`${P}/churches/populate/:state`,async(c)=>{
  try{
    const st=c.req.param("state").toUpperCase(),info=gS(st);
    if(!info)return c.json({error:`Unknown state: ${st}`},400);
    const force=c.req.query("force")==="true";
    const ex=await getChurches(st);
    if(!force&&Array.isArray(ex)&&ex.length)return c.json({message:`${info.n} already has ${ex.length} churches.`,count:ex.length,alreadyCached:true});
    // Public callers get exactly what the map auto-populates: an empty region,
    // or a force refresh of one stuck at the old 2000-result truncation. Each
    // region is then locked so a loop can't re-run Overpass and rewrite the
    // blob — a region costs at most one fetch per cooldown.
    const isMod=checkAdmin(c);
    if(!isMod){
      if(force&&!(Array.isArray(ex)&&ex.length===POPULATE_TRUNCATED_COUNT))return c.json({error:"Force refresh requires the moderator key"},403);
      const lock=await kv.get(POPULATE_LOCK(st));
      const now=Date.now();
      if(lock?.finishedAt&&now-lock.finishedAt<POPULATE_COOLDOWN_MS)return c.json({error:`${info.n} was populated recently. Try again later.`},429);
      if(lock?.startedAt&&!lock.finishedAt&&now-lock.startedAt<POPULATE_INFLIGHT_MS)return c.json({error:`${info.n} is already being populated. Try again shortly.`},429);
    }
    await kv.set(POPULATE_LOCK(st),{startedAt:Date.now()});
    console.log(`Populating ${info.n}${force?" (force)":""}...`);
    let r;
    try{
      const ch=await fetchCh(st);
      r=await finalizePopulate(st,ch,ex,force);
    }catch(e){
      // A failed run shouldn't block the next visitor's retry for the full cooldown.
      try{await kv.del(POPULATE_LOCK(st));}catch(_){}
      throw e;
    }
    await kv.set(POPULATE_LOCK(st),{startedAt:Date.now(),finishedAt:Date.now()});
    return c.json({message:`Populated ${r.count} churches for ${info.n}`,count:r.count,communityPreserved:r.communityPreserved,state:{abbrev:info.a,name:info.n,lat:info.la,lng:info.lo},ardaEnriched:r.ardaEnriched});
  }catch(e){console.log(`Populate error:${e}`);return serverError(c,e);}
});

app.get(`${P}/churches/denominations/all`,async(c)=>{
  try{
    const meta=await getMeta();const ps=listPopulated(meta?.stateCounts||{});
    if(!ps.length)return c.json({denominations:[]});
    const dc:Record<string,number>={};
    for(const{cc,abbrev:s}of ps){const ch=await getChurches(s,cc);if(Array.isArray(ch))for(const x of ch){dc[x.denomination||"Unknown"]=(dc[x.denomination||"Unknown"]||0)+1;}}
    return c.json({denominations:Object.entries(dc).sort((a,b)=>b[1]-a[1]).map(([name,count])=>({name,count}))});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({denominations:[],error:SERVER_ERROR_MSG},500);}
});

app.post(`${P}/churches/search/rebuild-index`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    const meta=await getMeta();const ps=listPopulated(meta?.stateCounts||{});
    if(!ps.length)return c.json({message:"No states populated.",rebuilt:0});
    let n=0;for(const{cc,abbrev:s}of ps){const ch=await getChurches(s,cc);if(Array.isArray(ch)&&ch.length){await writeIdx(s,ch);n++;}}
    await invalidateReviewStatsCache();
    return c.json({message:`Rebuilt indexes for ${n} states`,rebuilt:n});
  }catch(e){return serverError(c,e);}
});

// Backfill the church_search table from the KV search indexes, a few regions per
// call (keeps each request well inside edge limits). Loop with ?offset=<next>
// until done; pass the first call's startedAt back so a sync failure during the
// backfill isn't masked by marking the table ready. See scripts/backfill-church-search.mjs.
app.post(`${P}/churches/search/backfill`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    const offset=Math.max(0,parseInt(c.req.query("offset")||"0")||0);
    const count=Math.min(Math.max(1,parseInt(c.req.query("count")||"8")||8),25);
    const startedAt=c.req.query("startedAt")||new Date().toISOString();
    if(offset===0)await setSearchTableReady(false,"backfill");
    const meta=await getMeta();const ps=listPopulated(meta?.stateCounts||{});
    const slice=ps.slice(offset,offset+count);
    const synced:string[]=[],failed:string[]=[];
    for(const{cc,abbrev}of slice){
      let idx=await getSidx(abbrev,cc);
      if(!Array.isArray(idx)||!idx.length){
        const ch=await getChurches(abbrev,cc);
        idx=Array.isArray(ch)?buildIdx(addShortIdsUnique(ch,abbrev)):[];
      }
      (await syncSearchRegion(cc,abbrev,idx)?synced:failed).push(`${cc}:${abbrev}`);
    }
    const next=offset+slice.length;
    const done=next>=ps.length;
    let ready=false;
    if(done&&!failed.length){
      // Only mark ready if no sync (here or from a concurrent writeIdx) failed since this backfill began.
      const flag=await kv.get("church-search:ready");
      const failedSince=flag&&flag.ready===false&&flag.reason==="sync-failed"&&flag.at&&flag.at>startedAt;
      if(!failedSince){await setSearchTableReady(true);ready=true;}
    }
    return c.json({synced,failed,next:done?null:next,total:ps.length,startedAt,ready});
  }catch(e){return serverError(c,e);}
});

app.post(`${P}/admin/refresh-attendance`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    const stateParam=(c.req.query("state")||"").toUpperCase().trim();
    const meta=await getMeta(false);const populated=listPopulated(meta?.stateCounts||{});
    if(!populated.length)return c.json({message:"No states populated. Use POST /churches/populate/:state first.",refreshed:0});
    const states=stateParam?populated.filter(p=>p.abbrev===stateParam):populated;
    let refreshed=0;
    for(const{cc,abbrev:st}of states){
      const info=gS(st);if(!info)continue;
      try{
        const ch=await fetchCh(st);enrichARDA(ch);applyStateScaling(ch,st);
        const existing=await getChurches(st);
        if(Array.isArray(existing)&&existing.length)mergeUserFieldsFromExisting(existing,ch);
        const chWithShort=addShortIdsUnique(ch,st);
        await setChurches(st,chWithShort,undefined,existing);await writeIdx(st,chWithShort);
        void recordChurchAudit({state:st,action:"state_refreshed",old_value:Array.isArray(existing)?{churchCount:existing.length}:undefined,new_value:{churchCount:chWithShort.length},source:"refresh",actor_type:"system"});
        if(meta){meta.stateCounts=meta.stateCounts||{};setCount(meta.stateCounts,st,ch.length);meta.lastUpdated=new Date().toISOString();await kv.set("churches:meta",meta);invalidateMetaCache();}
        refreshed++;
      }catch(e){console.log(`Refresh ${st} error:${e}`);}
      if(states.length>1)await new Promise(r=>setTimeout(r,500));
    }
    await invalidateReviewStatsCache();
    return c.json({message:`Refreshed attendance for ${refreshed} state(s).`,refreshed});
  }catch(e){return serverError(c,e);}
});

// (Regrid enrichment endpoints removed; attendance is derived from OSM geometry and heuristics only.)

/**
 * Google Places bulk enrichment (pilot / throttled).
 * Query: dryRun=true|false, missingOnly=true|false (default true), limit=N (default 25, max 100),
 *        fetchDetails=true|false (default false — Text Search address first; opt-in Place Details for phone/website),
 *        nearLat=&nearLng=&nearRadiusKm= (optional metro filter; default radius 45km),
 *        cities=Los Angeles,Pasadena (optional city-name filter, case-insensitive substring).
 * Secret: GOOGLE_MAPS_API_KEY. Never writes serviceTimes from Google hours.
 * Queue order: no contact path first, then higher attendance.
 */
app.post(`${P}/admin/enrich-google/:state`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    const st=c.req.param("state").toUpperCase(),info=gS(st);
    if(!info)return c.json({error:`Unknown state: ${st}`},400);
    const apiKey=(env("GOOGLE_MAPS_API_KEY")||"").trim();
    const dryRun=c.req.query("dryRun")==="true";
    if(!apiKey&&!dryRun)return c.json({error:"GOOGLE_MAPS_API_KEY secret is not set"},503);
    const missingOnly=c.req.query("missingOnly")!=="false";
    // Default false: address from Text Search clears needs-review; Details burns scarcer free tier.
    const fetchDetails=c.req.query("fetchDetails")==="true";
    const limitRaw=parseInt(c.req.query("limit")||"25",10);
    const limit=Math.min(100,Math.max(1,Number.isFinite(limitRaw)?limitRaw:25));
    const nearLat=parseFloat(c.req.query("nearLat")||"");
    const nearLng=parseFloat(c.req.query("nearLng")||"");
    const nearRadiusKmRaw=parseFloat(c.req.query("nearRadiusKm")||"45");
    const nearRadiusKm=Number.isFinite(nearRadiusKmRaw)?Math.min(120,Math.max(5,nearRadiusKmRaw)):45;
    const hasNear=Number.isFinite(nearLat)&&Number.isFinite(nearLng);
    const cityFilters=(c.req.query("cities")||"").split(",").map((s)=>s.trim().toLowerCase()).filter(Boolean);

    const cc=regionCountry(st);
    let ch=await getChurches(st,cc);
    if(!ch||!Array.isArray(ch)||!ch.length)return c.json({error:`No churches for ${info.n}. Populate first.`,enriched:0},404);

    const corrections=await getApprovedCorrectionsForState(st);
    // Work on a shallow copy so community corrections inform missing-field selection without mutating KV.
    const working=ch.map((x:any)=>({...x}));
    mergeCorrectionsIntoChurches(working,corrections);
    const queue=working
      .filter((x:any)=>{
        if(missingOnly&&!churchMissingEnrichableFields(x))return false;
        if(hasNear){
          const lat=Number(x.lat),lng=Number(x.lng);
          if(!Number.isFinite(lat)||!Number.isFinite(lng))return false;
          // Inline haversine km (avoid pulling enrichment helpers for a one-liner).
          const toRad=(d:number)=>d*Math.PI/180;
          const R=6371;
          const dLat=toRad(lat-nearLat),dLng=toRad(lng-nearLng);
          const a=Math.sin(dLat/2)**2+Math.cos(toRad(nearLat))*Math.cos(toRad(lat))*Math.sin(dLng/2)**2;
          const km=2*R*Math.asin(Math.min(1,Math.sqrt(a)));
          if(km>nearRadiusKm)return false;
        }
        if(cityFilters.length){
          const city=String(x.city||"").trim().toLowerCase();
          if(!city||!cityFilters.some((f)=>city===f||city.includes(f)||f.includes(city)))return false;
        }
        return true;
      })
      .sort((a:any,b:any)=>{
        const aAll=churchNeedsReview(a).needsReview?1:0;
        const bAll=churchNeedsReview(b).needsReview?1:0;
        if(bAll!==aAll)return bAll-aAll;
        return (Number(b.attendance)||0)-(Number(a.attendance)||0);
      })
      .slice(0,limit);

    const counters=emptyCounters();
    const usedPlaceIds=new Set<string>();
    try{
      // US ids: TX-123; intl ids: CA-ON-123 — scan both legacy and namespaced prefixes.
      const prefixLists=await Promise.all([
        kv.getByPrefix(`enrichment:google:${st}-`),
        kv.getByPrefix(`enrichment:google:community-${st}-`),
        kv.getByPrefix(`enrichment:google:${cc}-${st}-`),
        kv.getByPrefix(`enrichment:google:community-${cc}-${st}-`),
      ]);
      for(const list of prefixLists){
        for(const v of Array.isArray(list)?list:[]){
          if(v&&typeof v==="object"&&(v as GoogleEnrichment).placeId&&(v as GoogleEnrichment).confidence==="high"){
            usedPlaceIds.add((v as GoogleEnrichment).placeId);
          }
        }
      }
    }catch(_){}
    const existingKeys=queue.map((x:any)=>googleEnrichmentKey(x.id));
    const existingVals=existingKeys.length?await kv.mget(existingKeys):[];

    let enriched=0,wouldEnrich=0,noMatch=0,skippedFresh=0,skippedComplete=0,duplicatePlace=0;
    const noMatchIds:string[]=[];
    const sample:GoogleEnrichment[]=[];

    for(let i=0;i<queue.length;i++){
      const church=queue[i];
      const existing=(existingVals[i]&&typeof existingVals[i]==="object")?(existingVals[i] as GoogleEnrichment):null;
      // dryRun without API key: count candidates only (no Places calls)
      if(dryRun&&!apiKey){
        wouldEnrich++;
        continue;
      }
      const result=await enrichOneChurch({
        apiKey,
        church,
        existing,
        usedPlaceIds,
        dryRun,
        missingOnly,
        fetchDetailsForContact:fetchDetails,
        counters,
        regionCode:cc,
      });
      if(result.status==="enriched"){
        await kv.set(googleEnrichmentKey(result.enrichment.churchId),result.enrichment);
        enriched++;
        if(sample.length<5)sample.push(result.enrichment);
      }else if(result.status==="would_enrich"){
        wouldEnrich++;
        if(sample.length<5)sample.push(result.enrichment);
      }else if(result.status==="no_match"){noMatch++;noMatchIds.push(church.id);}
      else if(result.status==="skipped_fresh")skippedFresh++;
      else if(result.status==="skipped_complete")skippedComplete++;
      else if(result.status==="duplicate_place")duplicatePlace++;
    }

    if(!dryRun&&noMatchIds.length){
      try{
        const prev=await kv.get(`enrichment:no_match:${st}`);
        const prevList=Array.isArray(prev)?prev as string:[];
        const merged=Array.from(new Set([...prevList,...noMatchIds]));
        await kv.set(`enrichment:no_match:${st}`,merged.slice(-5000));
      }catch(_){}
    }
    if(!dryRun&&enriched>0){
      // Persist contact-path stats including Places overlay for this state, then bust national cache.
      await persistStateReviewStatsWithOverlays(st,working);
      await invalidateReviewStatsCache();
      void recordChurchAudit({state:st,action:"google_places_enrich",new_value:{enriched,noMatch,duplicatePlace,limit},source:"admin_enrich_google",actor_type:"system"});
    }

    return c.json({
      message:dryRun
        ?`Dry-run Google Places enrich for ${info.n}: ${wouldEnrich||enriched} would enrich of ${queue.length} considered.`
        :`Google Places enrich for ${info.n}: wrote ${enriched} enrichment(s).`,
      state:st,
      country:cc,
      dryRun,
      missingOnly,
      fetchDetails,
      limit,
      near:hasNear?{lat:nearLat,lng:nearLng,radiusKm:nearRadiusKm}:null,
      cities:cityFilters.length?cityFilters:null,
      considered:queue.length,
      enriched,
      wouldEnrich,
      noMatch,
      skippedFresh,
      skippedComplete,
      duplicatePlace,
      apiCalls:counters,
      sample,
    });
  }catch(e){console.log(`enrich-google error:${e}`);return serverError(c,e);}
});

app.get(`${P}/population`,async(c)=>{
  try{
    // Static census data bundled with the function: no DB read, cache aggressively.
    c.header("Cache-Control","public, max-age=3600, stale-while-revalidate=86400");
    return c.json({populations:POP,source:"census-2023"});
  }catch(e){return c.json({populations:POP,source:"fallback"});}
});

app.post(`${P}/admin/cleanup-dc`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    let d=0;for(const k of["churches:DC","churches:sidx:DC","churches:US:DC","churches:sidx:US:DC"]){if(await kv.get(k)){await kv.del(k);d++;}}
    const meta=await getMeta(false);if(meta?.stateCounts){const before=Object.keys(meta.stateCounts).length;deleteCount(meta.stateCounts,"DC","US");if(Object.keys(meta.stateCounts).length!==before){await kv.set("churches:meta",meta);invalidateMetaCache();d++;}}
    if(d>0){void recordChurchAudit({state:"DC",action:"dc_removed",new_value:{deleted:d},source:"admin_dc_remove",actor_type:"system"});}
    await invalidateReviewStatsCache();
    return c.json({message:`DC cleanup done. ${d} removed.`,deleted:d});
  }catch(e){return serverError(c,e);}
});

app.post(`${P}/admin/cleanup-blocked-denominations`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    const meta=await getMeta(false);const sc:Record<string,number>={...(meta?.stateCounts||{})};
    const populated=listPopulated(sc);
    if(!populated.length)return c.json({message:"No states populated.",cleaned:0});
    let cleanedStates=0,removedTotal=0;
    for(const{cc,abbrev:st}of populated){
      const ch=await getChurches(st,cc);
      if(!Array.isArray(ch)||!ch.length)continue;
      const filtered=ch.filter((x:any)=>!isBlockedDenomination(x.denomination));
      const removed=ch.length-filtered.length;
      if(removed>0){
        await setChurches(st,filtered,cc,ch);
        await writeIdx(st,filtered);
        setCount(sc,st,filtered.length,cc);
        removedTotal+=removed;
        cleanedStates++;
        void recordChurchAudit({state:st,action:"cleanup_blocked_denominations",old_value:{churchCount:ch.length},new_value:{churchCount:filtered.length,removed},source:"admin_cleanup",actor_type:"system"});
      }
    }
    if(meta){meta.stateCounts=sc;meta.lastBlockedCleanup=new Date().toISOString();await kv.set("churches:meta",meta);invalidateMetaCache();}
    await invalidateReviewStatsCache();
    return c.json({message:`Cleanup complete. Removed ${removedTotal} churches across ${cleanedStates} states.`,removed:removedTotal,states:cleanedStates});
  }catch(e){return serverError(c,e);}
});

app.post(`${P}/admin/migrate-denominations`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    const meta=await getMeta(false);
    const allPop=listPopulated(meta?.stateCounts||{});
    if(!allPop.length)return c.json({message:"No states populated.",updatedStates:0,updatedChurches:0});
    const stateParam=(c.req.query("state")||"").toUpperCase().trim();
    const populated=stateParam?allPop.filter(p=>p.abbrev===stateParam):allPop;

    let updatedStates=0,updatedChurches=0;
    for(const{cc,abbrev:st}of populated){
      const ch=await getChurches(st,cc);
      if(!Array.isArray(ch)||!ch.length)continue;

      let changedInState=0;
      for(const church of ch){
        if(church?.denomination!=="Non-denominational")continue;
        const matchedByName=matchD((church?.name||"").toString().trim());
        if(matchedByName!=="Non-denominational"){
          church.denomination="Unknown";
          changedInState++;
        }
      }

      if(changedInState>0){
        await setChurches(st,ch,cc);
        await writeIdx(st,ch);
        updatedStates++;
        updatedChurches+=changedInState;
        void recordChurchAudit({state:st,action:"migrate_denominations_unknown",new_value:{updated:changedInState},source:"admin_migrate",actor_type:"system"});
      }
    }

    if(meta){
      meta.lastDenominationMigrationAt=new Date().toISOString();
      await kv.set("churches:meta",meta);invalidateMetaCache();
    }
    await invalidateReviewStatsCache();
    return c.json({message:`Migration complete. Updated ${updatedChurches} churches across ${updatedStates} states.`,updatedStates,updatedChurches});
  }catch(e){return serverError(c,e);}
});

app.post(`${P}/admin/remove-churches-by-name`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    const b=await c.req.json().catch(()=>({}));
    const name=typeof b?.name==="string"?b.name.trim():"";
    if(!name)return c.json({error:"Body must include { name: \"Church Name\" }"},400);
    const meta=await getMeta(false);const sc:Record<string,number>={...(meta?.stateCounts||{})};
    const populated=listPopulated(sc);
    let removedMain=0,removedPending=0;
    const norm=(s:string)=>s.trim().toLowerCase();
    const target=norm(name);
    for(const{cc,abbrev:st}of populated){
      const ch=await getChurches(st,cc);
      if(Array.isArray(ch)&&ch.length){
        const filtered=ch.filter((x:any)=>norm((x.name||"").trim())!==target);
        const r=ch.length-filtered.length;
        if(r>0){
          await setChurches(st,filtered,cc,ch);
          await writeIdx(st,filtered);
          setCount(sc,st,filtered.length,cc);
          removedMain+=r;
        }
      }
      const store=await getPending(st,cc);
      if(store&&Array.isArray(store.churches)&&store.churches.length){
        const before=store.churches.length;
        store.churches=store.churches.filter((pc:any)=>norm((pc.name||"").trim())!==target);
        const removedP=before-store.churches.length;
        if(removedP>0){await setPending(st,store,cc);removedPending+=removedP;}
      }
    }
    if(meta){meta.stateCounts=sc;await kv.set("churches:meta",meta);invalidateMetaCache();}
    if(removedMain>0||removedPending>0){void recordChurchAudit({state:"ALL",action:"remove_by_name",new_value:{name,removedMain,removedPending},source:"admin_remove_name",actor_type:"system"});}
    await invalidateReviewStatsCache();
    return c.json({message:`Removed ${removedMain} church(es) from main list and ${removedPending} from pending.`,removedMain,removedPending});
  }catch(e){return serverError(c,e);}
});

// ── Community routes ──
const THR=1;
const ALERT_THR=3;
const ADD_CHURCH_RATE_LIMIT=5;
const ADD_CHURCH_WINDOW_MS=15*60*1000;
// Each first-of-the-day confirm can rewrite a whole region blob, so cap how
// many distinct churches one IP can confirm, and skip the rewrite when the
// church was verified recently (lastVerified is display-only at this grain).
const CONFIRM_RATE_LIMIT=30;
const CONFIRM_WINDOW_MS=15*60*1000;
const CONFIRM_REWRITE_MIN_MS=60*60*1000;
const SENSITIVE_FIELDS=["name","website","address","reportClosed","reportDuplicate","reportOutOfScope","reportRelocated","homeCampusId"];
const REMOVAL_REPORT_FIELDS=new Set(["reportClosed","reportDuplicate","reportOutOfScope"]);
const TRANSFERRED_ON_RELOCATE=["website","serviceTimes","languages","ministries","pastorName","phone","email"] as const;
const moderatorKey=()=>env("MODERATOR_KEY")||"";
// Client IP for rate limits and vote dedupe. cf-connecting-ip is set by Cloudflare, so trust it
// only on the Worker (HMC_RUNTIME=worker); on Supabase anyone could send that header.
function cip(c:any):string{
  const cfIp=env("HMC_RUNTIME")==="worker"?c.req.header("cf-connecting-ip"):undefined;
  return cfIp||c.req.header("x-forwarded-for")?.split(",")[0]?.trim()||c.req.header("x-real-ip")||"unknown";
}
// Reviewers sign in through Cloudflare Access (reviewer-auth.ts). The shared moderator key still works
// while LEGACY_MODERATOR_KEY is not "off", in the x-moderator-key header (or ?key= until the switch).
// Maintenance routes take ADMIN_KEY in x-admin-key, so scripts never need a reviewer identity.
const reviewerOfRequest=(c:any):Reviewer|null=>c.get?.("reviewer")??null;
function legacyModKey(c:any):string{
  if(env("LEGACY_MODERATOR_KEY")==="off")return"";
  return c.req.header("x-moderator-key")||new URL(c.req.url).searchParams.get("key")||"";
}
function checkModKey(c:any):boolean{
  if(reviewerOfRequest(c))return true;
  const k=legacyModKey(c);const mk=moderatorKey();return!!mk&&sameSecret(k,mk);
}
function checkAdmin(c:any):boolean{
  if(checkModKey(c))return true;
  const ak=env("ADMIN_KEY")||"";return!!ak&&sameSecret(c.req.header("x-admin-key")||"",ak);
}
/** The reviewer's identity for audit rows and "in review" claims. */
function getModKey(c:any):string{
  const r=reviewerOfRequest(c);
  if(r)return`reviewer:${r.id}`;
  return legacyModKey(c);
}
function inReviewKVKey(modKey:string):string{let h=0;for(let i=0;i<modKey.length;i++)h=((h<<5)-h+modKey.charCodeAt(i))|0;return`moderate:in-review:${Math.abs(h).toString(36)}`;}
function modKeyHash(modKey:string):string{let h=0;for(let i=0;i<modKey.length;i++)h=((h<<5)-h+modKey.charCodeAt(i))|0;return Math.abs(h).toString(36);}
const IN_REVIEW_GLOBAL_KEY="moderate:in-review:global";
/** True if lat/lng fall inside a region's bounds (with small padding). */
function coordsInRegion(lat:number,lng:number,stateAbbrev:string,padDeg=0.5):boolean{
  const b=regionBounds(stateAbbrev);
  if(!b)return false;
  const[s,w,n,e]=b;
  return lat>=s-padDeg&&lat<=n+padDeg&&lng>=w-padDeg&&lng<=e+padDeg;
}

/** Server-side geocoding via Nominatim (OpenStreetMap). Returns null on failure — never throws. */
async function geocodeAddress(street:string,city:string,stateAbbrev:string):Promise<{lat:number;lng:number}|null>{
  const s=(street??"").trim(),c=(city??"").trim(),st=(stateAbbrev??"").trim().toUpperCase();
  if(!s||!c||!st||!isValidRegion(st))return null;
  const cc=regionCountry(st);
  const regionName=gS(st)?.n||st;
  const q=cc==="US"?`${s}, ${c}, ${st}, USA`:`${s}, ${c}, ${regionName}`;
  try{
    const url=`https://nominatim.openstreetmap.org/search?${new URLSearchParams({q,format:"json",limit:"1",countrycodes:cc.toLowerCase()})}`;
    const res=await fetch(url,{headers:{"User-Agent":"HereIsMyChurch/1.0 (church map app)"}});
    if(!res.ok)return null;
    const data=await res.json();
    const first=Array.isArray(data)?data[0]:null;
    if(!first||first.lat==null||first.lon==null)return null;
    const lat=parseFloat(first.lat),lng=parseFloat(first.lon);
    if(isNaN(lat)||isNaN(lng))return null;
    if(!coordsInRegion(lat,lng,st))return null;
    return {lat,lng};
  }catch{return null;}
}

const REVERSE_GEOCODE_TTL_MS=30*24*60*60*1000;
type ReverseGeocode={address:string;city:string;postcode:string;state:string;country:string};
/** Address for a point (Nominatim /reverse), cached by coordinates rounded to ~11 m. Nominatim allows
 *  one request a second, so callers share a global throttle; a busy second returns null (try again). */
async function reverseGeocode(lat:number,lng:number):Promise<ReverseGeocode|null|"busy">{
  const key=`geocode-reverse:${lat.toFixed(4)},${lng.toFixed(4)}`;
  const cached=await kv.get(key);
  if(cached&&Date.now()-(cached.at||0)<REVERSE_GEOCODE_TTL_MS)return cached.value??null;
  const last=Number(await kv.get("geocode-reverse:last")||0);
  if(Date.now()-last<1000)return "busy";
  await kv.set("geocode-reverse:last",Date.now());
  try{
    const url=`https://nominatim.openstreetmap.org/reverse?${new URLSearchParams({lat:String(lat),lon:String(lng),format:"jsonv2",addressdetails:"1",zoom:"18"})}`;
    const res=await fetch(url,{headers:{"User-Agent":"HereIsMyChurch/1.0 (church map app)"}});
    if(!res.ok)return null;
    const d=await res.json() as any;
    const a=d?.address||{};
    const street=[a.house_number,a.road||a.pedestrian||a.footway].filter(Boolean).join(" ");
    const value:ReverseGeocode|null=d&&!d.error?{
      address:street,
      city:a.city||a.town||a.village||a.hamlet||a.suburb||a.county||"",
      postcode:a.postcode||"",
      state:String(a["ISO3166-2-lvl4"]||"").split("-")[1]||"",
      country:String(a.country_code||"").toUpperCase(),
    }:null;
    await kv.set(key,{at:Date.now(),value});
    return value;
  }catch{return null;}
}

const SIMILAR_MAX=5;
/** Near-duplicate candidates for add-church, using the same matcher as the add form (shared/church-match.ts). */
function findSimilarChurchesServer(name:string,lat:number,lng:number,city:string,state:string,churches:any[],address=""):any[]{
  if(!name.trim()||!Array.isArray(churches)||!churches.length)return [];
  const st=state.toUpperCase();
  const pool=churches.filter((c:any)=>(c.state||"").toUpperCase()===st);
  return findLikelyDuplicates({name,lat,lng,city,address},pool,{limit:SIMILAR_MAX})
    .map(m=>({...m.church,matchReasons:m.reasons,...(m.distanceM!=null?{distanceM:m.distanceM}:{})}));
}
/** A supplied region code, if it's a real region in the same country as the church's; otherwise the church's own. */
function resolveRegionCode(code:unknown,churchRegion:string):string{
  const c=String(code??"").trim().toUpperCase();
  const own=String(churchRegion||"").toUpperCase();
  if(c&&isValidRegion(c)&&(!own||!isValidRegion(own)||regionCountry(c)===regionCountry(own)))return c;
  return own;
}
type ParsedAddress={address:string;city:string;state:string;postcode?:string;lat?:number;lng?:number};
/** Address value as stored in suggestions: JSON {address,city,state|region,postcode?,lat?,lng?} or "street, city, region".
 *  Works worldwide: the region falls back to the church's, and coordinates are kept only when inside that region. */
function parseAddressValue(raw:unknown,churchRegion:string):ParsedAddress|null{
  const val=String(raw??"").trim();
  if(!val)return null;
  if(val.startsWith("{")){
    let o:Record<string,unknown>;
    try{o=JSON.parse(val) as Record<string,unknown>;}catch{return null;}
    const state=resolveRegionCode(o.state??o.region,churchRegion);
    const out:ParsedAddress={address:String(o.address??"").trim(),city:String(o.city??"").trim(),state};
    const postcode=String(o.postcode??"").trim();if(postcode)out.postcode=postcode.slice(0,20);
    const lat=typeof o.lat==="number"&&!isNaN(o.lat)?o.lat:undefined;
    const lng=typeof o.lng==="number"&&!isNaN(o.lng)?o.lng:undefined;
    if(lat!=null&&lng!=null&&state&&coordsInRegion(lat,lng,state)){out.lat=lat;out.lng=lng;}
    return out;
  }
  const parts=val.split(",").map((s:string)=>s.trim());
  return{address:parts[0]??"",city:parts[1]??"",state:resolveRegionCode(parts[2],churchRegion)};
}
const VF=["name","website","address","reportClosed","reportDuplicate","reportOutOfScope","reportRelocated","attendance","denomination","serviceTimes","languages","ministries","pastorName","phone","email","homeCampusId"];
/** held: "exclude" (default) leaves out Lookup's votes on LOOKUP_MODERATED_FIELDS, which only a moderator
 *  can apply; "only" counts just those. Votes older than VOTE_TTL_MS never count. */
function consensus(subs:any[],opts:{held?:"exclude"|"only"}={}){
  const res:Record<string,any>={};
  const held=opts.held??"exclude";
  const live=liveVotes(Array.isArray(subs)?subs:[]).filter((s:any)=>held==="only"?isHeldVote(s):!isHeldVote(s));
  for(const f of VF){
    const fs=live.filter((s:any)=>s.field===f);
    const byIp=new Map<string,any>();for(const s of fs){const e=byIp.get(s.ip);if(!e||s.timestamp>e.timestamp)byIp.set(s.ip,s);}
    const u=Array.from(byIp.values()),v=u.length;
    // Build submissions breakdown (value -> count)
    const vc=new Map<string,number>();for(const s of u){const k=f==="attendance"?String(Math.round(parseFloat(s.value)||0)):s.value.trim();vc.set(k,(vc.get(k)||0)+1);}
    const submissions=Array.from(vc.entries()).map(([val,count])=>({value:val,count})).sort((a,b)=>b.count-a.count);
    if(f==="attendance"){const vals=u.map((s:any)=>parseFloat(s.value)).filter((n:number)=>!isNaN(n));const avg=vals.length?Math.round(vals.reduce((a:number,b:number)=>a+b,0)/vals.length):null;res[f]={approved:v>=THR&&avg!==null,value:v>=THR&&avg!==null?String(avg):null,votes:v,needed:THR,submissions};}
    else{
      // Most votes wins; on a tie the newest value wins, so a correction isn't outvoted by the stale value it replaces.
      let av:string|null=null,mx=0,mxAt=-1;
      for(const[val,cnt]of vc){
        if(cnt<THR)continue;
        const latest=u.filter((s:any)=>s.value.trim()===val).sort((a:any,b:any)=>b.timestamp-a.timestamp)[0];
        if(cnt>mx||(cnt===mx&&latest.timestamp>mxAt)){av=latest.value.trim();mx=cnt;mxAt=latest.timestamp;}
      }
      res[f]={approved:av!==null,value:av,votes:v,needed:THR,submissions};
    }
  }
  return res;
}

function medianOfUnsortedArray(arr:number[]):number{
  if(!arr.length)return 0;
  const s=[...arr].sort((a,b)=>a-b),m=Math.floor(s.length/2);
  return s.length%2?s[m]:Math.round((s[m-1]+s[m])/2);
}

async function computeCalibrationForState(st:string,churches:any[]):Promise<{medians:Record<string,number>;approvedChurchIds:string[]}>{
  const churchById=new Map<string,any>();for(const c of churches)churchById.set(c.id,c);
  const denomValues:Record<string,number[]>={};
  const approvedChurchIds:string[]=[];
  const [regular,community]=await Promise.all([kv.getByPrefix(`suggestions:${st}-`),kv.getByPrefix(`suggestions:community-${st}-`)]);
  const all=[...(Array.isArray(regular)?regular:[]),...(Array.isArray(community)?community:[])];
  for(const entry of all){
    if(!entry||!Array.isArray(entry.submissions))continue;
    const id=entry.churchId||"";if(!id)continue;
    const con=consensus(entry.submissions);
    const attData=con.attendance as {approved?:boolean;value?:string}|undefined;
    if(attData?.approved&&attData?.value!=null){
      const v=parseInt(attData.value);if(!isNaN(v)&&v>0){
        approvedChurchIds.push(id);
        const ch=churchById.get(id);const denom=(ch?.denomination||"Unknown").trim()||"Unknown";
        if(!denomValues[denom])denomValues[denom]=[];denomValues[denom].push(v);
      }
    }
  }
  const medians:Record<string,number>={};
  for(const[denom,vals]of Object.entries(denomValues))if(vals.length)medians[denom]=medianOfUnsortedArray(vals);
  return{medians,approvedChurchIds};
}

function applyCalibrationToChurches(churches:any[],cal:{medians:Record<string,number>;approvedChurchIds:string[]}):void{
  const approvedSet=new Set(cal.approvedChurchIds);
  for(const c of churches){
    if(approvedSet.has(c.id))continue;
    const denom=(c.denomination||"Unknown").trim()||"Unknown";
    const med=cal.medians[denom];if(med==null)continue;
    const floor=Math.round(med*0.75);const cap=Math.min(25000,Math.round((c.attendance||10)*1.5));
    const newAtt=Math.max(c.attendance||10,floor);
    c.attendance=Math.min(Math.max(10,Math.round(newAtt)),cap);
  }
}

type ApplyResult={updated:boolean;state?:string;churches?:any[];corrections?:Record<string,any>;previousValues?:Record<string,string>};
type AuditContext={source:string;actorIp?:string;actorModKey?:string;actor?:{type:"moderator";key:string}|{type:"system";id:string}|{type:"church";id:string}};
async function applyApprovedCorrections(churchId:string,con:Record<string,any>,auditContext?:AuditContext,sourceChurches?:any[]):Promise<ApplyResult>{
  const corrections:Record<string,any>={};
  for(const[field,data]of Object.entries(con)){if((data as any).approved&&(data as any).value!==null)corrections[field]=(data as any).value;}
  if(!Object.keys(corrections).length)return {updated:false};
  const st=regionFromChurchId(churchId);
  if(!st||!isValidRegion(st))return {updated:false};
  const churches=sourceChurches??await getChurches(st);
  if(!Array.isArray(churches))return {updated:false};
  const auditEntries:{field:string;oldVal:unknown;newVal:unknown}[]=[];
  const previousValues:Record<string,string>={};
  let updated=false;let auditChurchName:string|null=null;let auditChurchCityState:string|null=null;
  for(const ch of churches){
    if(ch.id===churchId){
      auditChurchName=ch.name||null;auditChurchCityState=[ch.city,ch.state].filter(Boolean).join(", ")||null;
      for(const[f,v]of Object.entries(corrections)){
        const oldVal=(ch as any)[f];
        const oldValForStorage=f==="address"?[ch.address,ch.city,ch.state].filter(Boolean).join(", "):String(oldVal??"");
        auditEntries.push({field:f,oldVal,newVal:v});
        previousValues[f]=oldValForStorage;
        if(f==="attendance"){ch.attendance=parseInt(v)||ch.attendance;}
        else if(f==="languages"||f==="ministries"){ch[f]=String(v).split(",").map((s:string)=>s.trim()).filter(Boolean);}
        else if(f==="address"){
          // Worldwide: the region stays the church's unless a valid code in the same country is given, and
          // coordinates are kept only inside that region; otherwise geocode in the church's country.
          const parsed=parseAddressValue(v,(ch as any).state||st);
          if(!parsed){(ch as any).address=String(v).trim();}
          else{
            (ch as any).address=parsed.address;
            (ch as any).city=parsed.city;
            (ch as any).state=parsed.state;
            if(parsed.postcode)(ch as any).postcode=parsed.postcode;
            if(parsed.lat!=null&&parsed.lng!=null){(ch as any).lat=parsed.lat;(ch as any).lng=parsed.lng;}
            else{
              const geo=await geocodeAddress(parsed.address,parsed.city,parsed.state);
              if(geo){(ch as any).lat=geo.lat;(ch as any).lng=geo.lng;}
            }
          }
        }
        else if(f==="phone"){(ch as any).phone=normalizePhone(String(v),regionCountry((ch as any).state||st))||undefined;}
        else if(f==="serviceTimes"){(ch as any).serviceTimes=normalizeServiceTimes(String(v))||undefined;}
        else if(f==="homeCampusId"){(ch as any).homeCampusId=(String(v).trim()||undefined);}
        else if(f==="reportClosed"||f==="reportDuplicate"||f==="reportOutOfScope"||f==="reportRelocated"){/* report fields applied via dedicated handlers */}
        else{(ch as any)[f]=v;}
      }
      // Service-time email confirmation cannot resolve a relocation warning.
      if((ch as any).listingStatus==="pending_reverify" && !(["church_email_update", "attendance_calibration"].includes(auditContext?.source || ""))){
        delete (ch as any).listingStatus;
        auditEntries.push({field:"listingStatus",oldVal:"pending_reverify",newVal:null});
      }
      if (auditContext?.source !== "attendance_calibration") ch.lastVerified=Date.now();
      updated=true;
      break;
    }
  }
  if(updated){
    await setChurches(st,churches);
    if(auditContext){const a=auditContext.actor;const opts:AuditActorOpts|undefined=a?(a.type==="moderator"?{hashModKey:a.key}:{actor:{type:a.type,id:a.id}}):auditContext.actorModKey?{hashModKey:auditContext.actorModKey}:auditContext.actorIp?{hashIp:auditContext.actorIp}:undefined;for(const e of auditEntries){await recordChurchAudit({church_id:churchId,church_name:auditChurchName,church_city_state:auditChurchCityState,state:st,action:"field_updated",field:e.field,old_value:e.oldVal,new_value:e.newVal,source:auditContext.source},opts);}}
    await persistStateReviewStats(st,churches);
    await invalidateReviewStatsCache();
    return {updated:true,state:st,churches,corrections,previousValues};
  }
  return {updated:false};
}
// Registered with waitUntil (callers fire and forget), so Workers finish it after the response.
function runDeferredIndexAndStats(st:string,churches:any[],churchId:string,corrections:Record<string,any>):Promise<void>{
  const p=runDeferredIndexAndStatsNow(st,churches,churchId,corrections);
  waitUntil(p);
  return p;
}
async function runDeferredIndexAndStatsNow(st:string,churches:any[],churchId:string,corrections:Record<string,any>):Promise<void>{
  await writeIdx(st,churches);
  try{await kv.del(`calibration:${st}`);}catch(_){}
  const statsKey="community:stats";const stats=(await kv.get(statsKey))||{totalCorrections:0,churchesImproved:[],totalConfirmations:0,corrections:[]};
  const improved=Array.isArray(stats.churchesImproved)?stats.churchesImproved:[];
  if(!improved.includes(churchId))improved.push(churchId);
  stats.churchesImproved=improved;stats.totalCorrections=(stats.totalCorrections||0)+Object.keys(corrections).length;
  const history=Array.isArray(stats.corrections)?stats.corrections:[];
  for(const[f,v]of Object.entries(corrections))history.unshift({churchId,field:f,value:v,appliedAt:Date.now()});
  stats.corrections=history.slice(0,500);stats.lastUpdated=Date.now();
  await kv.set(statsKey,stats);
}

type SuggestionSubmitOk={ok:true;field:string;applied:boolean;needsModeration?:boolean;reviewBy?:"church";consensus:any;allFields:Record<string,any>};
type SuggestionSubmitErr={ok:false;status:number;error:string};
type SuggestionSubmitResult=SuggestionSubmitOk|SuggestionSubmitErr;

/** Shared suggest path for site + partner /v1. Same VF, consensus, sensitive-field moderation rules. */
// ── Input hygiene for public write routes ──
const FIELD_MAX_LEN:Record<string,number>={name:120,pastorName:120,email:254,website:300,address:300,denomination:80,languages:500,ministries:500,serviceTimes:500,phone:40};
const DEFAULT_FIELD_MAX=500;
const EMAIL_RE=/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** http(s) URL or null; adds https:// when the scheme is missing, rejects javascript:/data: etc. */
function normalizeWebsite(raw:unknown):string|null{
  const s=String(raw??"").trim();
  if(!s)return "";
  const withScheme=/^[a-z][a-z0-9+.-]*:/i.test(s)?s:`https://${s}`;
  try{
    const u=new URL(withScheme);
    if(u.protocol!=="http:"&&u.protocol!=="https:")return null;
    if(!u.hostname.includes("."))return null;
    return u.toString();
  }catch{return null;}
}
/** Array of short strings (languages/ministries), or undefined. */
function cleanStringList(v:unknown,maxItems=20,maxLen=60):string[]|undefined{
  if(!Array.isArray(v))return undefined;
  const out=v.filter((x)=>typeof x==="string").map((x)=>x.trim().slice(0,maxLen)).filter(Boolean).slice(0,maxItems);
  return out.length?out:undefined;
}
/** Fixed-window per-IP limit backed by KV. Returns false when over the limit. */
async function ipRateLimit(bucket:string,ip:string,limit:number,windowMs:number):Promise<boolean>{
  const key=`ratelimit:${bucket}:${ip}`;
  const raw=await kv.get(key);const now=Date.now();
  const data=(!raw||(now-(raw.windowStart||0))>windowMs)?{count:1,windowStart:now}:{count:(raw.count||0)+1,windowStart:raw.windowStart||now};
  if(data.count>limit)return false;
  await kv.set(key,data);
  return true;
}
const SUGGESTION_RATE_LIMIT=60;            // per IP per hour
const SUGGESTION_WINDOW_MS=60*60*1000;

/** Validates and normalizes one suggestion without writing anything, so callers can rate-limit only valid ones. */
function prepareSuggestion(churchId:string,field:string,value:unknown):{ok:true;storeValue:string}|SuggestionSubmitErr{
  if(!churchId||!field)return{ok:false,status:400,error:"Missing fields"};
  if(value===undefined||value===null)return{ok:false,status:400,error:"Value is required"};
  if(!VF.includes(field))return{ok:false,status:400,error:"Invalid field"};
  if(field==="denomination"&&isBlockedDenomination(String(value)))return{ok:false,status:400,error:"Denomination not supported"};
  if(field==="attendance"){const n=parseInt(String(value));if(isNaN(n)||n<1||n>50000)return{ok:false,status:400,error:"Attendance 1-50000"};}
  if(field==="homeCampusId"){const v=String(value).trim();if(v&&!stateFromChurchId(v))return{ok:false,status:400,error:"Invalid church ID format"};}
  let storeValue=String(value).trim();
  if(!storeValue&&field!=="homeCampusId")return{ok:false,status:400,error:"Value is required"};
  if(!regionFromChurchId(churchId))return{ok:false,status:400,error:"Invalid church ID"};
  const maxLen=FIELD_MAX_LEN[field]??(field==="reportRelocated"?600:DEFAULT_FIELD_MAX);
  if(storeValue.length>maxLen)return{ok:false,status:400,error:`Value is too long (max ${maxLen} characters)`};
  if(field==="website"){const w=normalizeWebsite(storeValue);if(w===null)return{ok:false,status:400,error:"Website must be an http(s) link"};storeValue=w;}
  if(field==="email"&&!EMAIL_RE.test(storeValue))return{ok:false,status:400,error:"Invalid email address"};
  if(field==="reportClosed"){storeValue="closed";}
  if(field==="reportOutOfScope"){storeValue="out_of_scope";}
  if(field==="reportDuplicate"){if(!stateFromChurchId(storeValue))return{ok:false,status:400,error:"Invalid church ID format"};if(storeValue===churchId)return{ok:false,status:400,error:"Cannot report self as duplicate"};}
  if(field==="reportRelocated"){
    const churchSt=regionFromChurchId(churchId);
    if(!churchSt||!isValidRegion(churchSt))return{ok:false,status:400,error:"Invalid church ID"};
    // Region codes are 2–20 characters worldwide; a missing or unknown one means the church's own region.
    const parsed=parseAddressValue(storeValue,churchSt);
    if(!parsed)return{ok:false,status:400,error:"Invalid address format"};
    const street=parsed.address,city=parsed.city,stateAbbrev=parsed.state;
    if(!street||!city||!stateAbbrev)return{ok:false,status:400,error:"Street, city, and state are required"};
    if(!isValidRegion(stateAbbrev))return{ok:false,status:400,error:"Invalid state"};
    if(stateAbbrev!==churchSt)return{ok:false,status:400,error:"New address must be in the same state/region as this church"};
  }
  if(field==="name"&&storeValue.length<2)return{ok:false,status:400,error:"Church name must be at least 2 characters"};
  if(field==="phone"){storeValue=normalizePhone(storeValue,regionCountry(regionFromChurchId(churchId)!));if(!storeValue)return{ok:false,status:400,error:"Invalid phone number"};}
  if(field==="serviceTimes"){storeValue=normalizeServiceTimes(storeValue);if(!storeValue)return{ok:false,status:400,error:"Invalid service times"};}
  return{ok:true,storeValue};
}

async function submitSuggestionCore(opts:{churchId:string;field:string;value:unknown;actorKey:string;auditSource:string}):Promise<SuggestionSubmitResult>{
  const{churchId,field,value,actorKey,auditSource}=opts;
  const prepared=prepareSuggestion(churchId,field,value);
  if(!prepared.ok)return prepared;
  const storeValue=prepared.storeValue;
  const k=`suggestions:${churchId}`;const ex=(await kv.get(k))||{churchId,submissions:[]};
  if(!ex.churchId)ex.churchId=churchId;
  if(!Array.isArray(ex.submissions))ex.submissions=[];
  // Read the stored listing, never a suggestion overlay, before deciding whether an edit can publish.
  const st=regionFromChurchId(churchId)!;
  const churches=await getChurches(st);
  const church=Array.isArray(churches)?churches.find((ch:any)=>ch.id===churchId):null;
  if(!church)return{ok:false,status:404,error:"Church not found"};
  const now=Date.now();
  if(!(await ipRateLimit("church-suggestion",churchId,20,3600000)))return{ok:false,status:429,error:"This church has received many edits. Please try again later."};
  const isSensitive=SENSITIVE_FIELDS.includes(field);
  // On a claimed church, everyone but the verified inbox suggests; the church decides first.
  // Private attendance stays with the existing estimate rules.
  // Spam never reaches the church's inbox; the engine rejects it instead.
  const claimedListing=field!=="attendance"&&(await claimState(church)).claimed;
  const ownerFirst=claimedListing&&!spamReason(field,String(prepared.storeValue));
  // Replacements and disputes remain proposals; a new vote cannot overwrite the accepted vote.
  const held=claimedListing||!isSensitive&&(ALWAYS_HELD_FIELDS.has(field)||!isBlankContributionValue(church[field])||
    ex.submissions.some((s:any)=>s.field===field&&s.value!==storeValue)||
    LOOKUP_MODERATED_FIELDS.has(field)&&auditSource.startsWith("lookup:"));
  const previous=ex.submissions.find((s:any)=>s.ip===actorKey&&s.field===field&&
    s.timestamp>now-86400000&&isHeldVote(s)===held);
  const submission:any={ip:actorKey,field,value:storeValue,timestamp:now,source:auditSource,needsModeration:held};
  if(ownerFirst){submission.reviewBy="church";submission.ownerDeadline=now+ownerReviewMs();}
  if(previous)Object.assign(previous,submission);else ex.submissions.push(submission);
  await kv.set(k,ex);const con=consensus(ex.submissions);
  if(isSensitive||held)await queueForModeration(churchId,field);
  if(isSensitive||held){
    const shown=held?consensus(ex.submissions,{held:"only"}):con;
    if(ownerFirst)await queueOwnerDigest(churchId);
    return{ok:true,field,consensus:shown[field],allFields:con,applied:false,needsModeration:true,...(ownerFirst?{reviewBy:"church" as const}:{})};
  }
  // Apply only this field, using the listing snapshot from before the vote was stored.
  // An unrelated submission must never sweep another field's old votes onto a newer listing.
  const safeCon:Record<string,any>={[field]:con[field]};
  let applied:ApplyResult;
  try{applied=await applyApprovedCorrections(churchId,safeCon,{source:auditSource,actorIp:actorKey},churches);}
  catch(e){
    if(!(e instanceof EditConflictError))throw e;
    const latest=await kv.get(k);
    const vote=latest?.submissions?.find((s:any)=>s.ip===actorKey&&s.field===field&&s.value===storeValue&&!isHeldVote(s));
    if(!vote)throw e;
    vote.needsModeration=true;await kv.set(k,latest);
    const shown=consensus(latest.submissions,{held:"only"}),publicCon=consensus(latest.submissions);
    return{ok:true,field,consensus:shown[field],allFields:publicCon,applied:false,needsModeration:true};
  }
  if(applied.updated&&applied.state&&applied.churches&&applied.corrections){void runDeferredIndexAndStats(applied.state,applied.churches,churchId,applied.corrections).catch(()=>{});}
  // A first value went live; the engine still checks it for spam afterwards.
  if(applied.updated&&field!=="attendance")await queueForModeration(churchId,field,true);
  // Attendance is averaged across votes, so it never equals one submission.
  return{ok:true,field,consensus:con[field],allFields:con,applied:applied.updated&&(field==="attendance"||con[field]?.value===storeValue)};
}

function leanConsensusField(d:any):{votes:number;needed:number;approved:boolean;value:string|null}|undefined{
  if(!d)return undefined;
  return{votes:d.votes??0,needed:d.needed??THR,approved:!!d.approved,value:d.value??null};
}

function getSuggestionsStatusForChurch(subs:any[]):{
  fields:Record<string,{votes:number;needed:number;approved:boolean;value:string|null;needsModeration:boolean;reviewBy?:"church"}>;
}{
  const con=consensus(subs);
  const held=consensus(subs,{held:"only"});
  const fields:Record<string,{votes:number;needed:number;approved:boolean;value:string|null;needsModeration:boolean;reviewBy?:"church"}>={};
  for(const f of VF){
    const d=(held[f]?.votes>0?held[f]:con[f]) as any;
    if(!d||!(d.votes>0))continue;
    const sensitive=SENSITIVE_FIELDS.includes(f)||held[f]?.votes>0;
    // Sensitive: votes mean pending mod (consensus.approved ≠ applied to KV). Non-sensitive: applied when approved.
    fields[f]={
      votes:d.votes??0,
      needed:d.needed??THR,
      approved:!!d.approved,
      value:d.value??null,
      needsModeration:sensitive,
      ...(subs.some((s:any)=>s.field===f&&awaitingChurch(s))?{reviewBy:"church" as const}:{}),
    };
  }
  return{fields};
}

type ConfirmResult=
  |{ok:false;status:number;error:string}
  |{ok:true;alreadyConfirmed?:boolean;totalConfirmations:number;success:true};

async function confirmChurchCore(opts:{churchId:string;actorKey:string;auditSource:string}):Promise<ConfirmResult>{
  const{churchId,actorKey,auditSource}=opts;
  const st=regionFromChurchId(churchId);
  if(!st||!isValidRegion(st))return{ok:false,status:400,error:"Invalid church ID"};
  const confirmKey=`confirms:${churchId}`;const existing=(await kv.get(confirmKey))||{confirmations:[]};
  if(!Array.isArray(existing.confirmations))existing.confirmations=[];
  const day=Date.now()-86400000;
  if(existing.confirmations.find((conf:any)=>conf.ip===actorKey&&conf.timestamp>day)){
    return{ok:true,success:true,alreadyConfirmed:true,totalConfirmations:existing.confirmations.length};
  }
  existing.confirmations.push({ip:actorKey,timestamp:Date.now(),source:auditSource});
  await kv.set(confirmKey,existing);
  const churches=await getChurches(st);
  if(Array.isArray(churches)){
    const ch=churches.find((x:any)=>x.id===churchId);
    if(ch){
      if(!(typeof ch.lastVerified==="number"&&Date.now()-ch.lastVerified<CONFIRM_REWRITE_MIN_MS)){
        ch.lastVerified=Date.now();
        await setChurches(st,churches);
      }
      void recordChurchAudit({church_id:churchId,church_name:ch.name,church_city_state:[ch.city,ch.state].filter(Boolean).join(", "),state:st,action:"church_confirmed",source:auditSource},{hashIp:actorKey});
    }
  }
  const stats=(await kv.get("community:stats"))||{totalCorrections:0,churchesImproved:[],totalConfirmations:0,corrections:[]};
  stats.totalConfirmations=(stats.totalConfirmations||0)+1;stats.lastUpdated=Date.now();await kv.set("community:stats",stats);
  return{ok:true,success:true,totalConfirmations:existing.confirmations.length};
}

registerAttendanceCalibrationRoutes(app, P, {
  authorized: checkModKey,
  apply: async (id, estimate, expected, modKey) => {
    const st = regionFromChurchId(id); const rows = st ? await getChurches(st) : [];
    const church = Array.isArray(rows) ? rows.find((r: any) => r.id === id) : null;
    if (!church || (church.attendance || null) !== expected) throw new EditConflictError();
    const result = await applyApprovedCorrections(id, { attendance: { approved: true, value: String(estimate) } }, { source: "attendance_calibration", actorModKey: modKey }, rows);
    if (!result.updated) throw new Error("Listing unavailable");
    if (result.state && result.churches && result.corrections) await runDeferredIndexAndStats(result.state, result.churches, id, result.corrections);
  },
});

registerChurchPortalRoutes(app, P, {
  pending: (entry, church) => {
    if (!church || !Array.isArray(entry?.submissions)) return 0;
    const con = consensus(entry.submissions), held = consensus(entry.submissions, { held: "only" });
    return VF.filter(f => {
      const d = (held[f]?.votes > 0 ? held[f] : con[f]) as any;
      return d?.votes > 0 && (!d.approved || SENSITIVE_FIELDS.includes(f) || held[f]?.votes > 0) && !suggestionAlreadySaved(entry, f, d.value ?? d.submissions?.[0]?.value, church);
    }).length;
  },
  rateLimit: c => ipRateLimit("church-portal", cip(c), 30, 3600000),
  applyOwner: (churchId, fields, emailHash) => applyOwnerEdits(churchId, fields, emailHash),
  pendingForOwner: (ch) => pendingForOwner(ch),
  accept: async (churchId, field, value, reviewVersion, emailHash) => { const r = await approveSuggestion({ churchId, field, value, reviewVersion, actor: { type: "church", id: ownerActorKey(emailHash) }, source: "church_owner" }); if (r.ok && usesD1()) await recordPersonDecision(churchId, field, "church_accept", value, ownerActorKey(emailHash)); return r; },
  decline: async (churchId, field, value, reviewVersion, emailHash) => { const r = await rejectSuggestion({ churchId, field, value, reviewVersion, actor: { type: "church", id: ownerActorKey(emailHash) }, source: "church_owner" }); if (r.ok && usesD1()) await recordPersonDecision(churchId, field, "church_decline", value, ownerActorKey(emailHash)); return r; },
  setOwnerEmail: (churchId, email, emailHash) => setOwnerEmail(churchId, email, emailHash),
});

// Fields the verified church inbox can change directly from the portal. Email goes through
// a confirmation sent to the new address (church-portal.ts); attendance is reported privately.
const OWNER_FIELDS=["name","address","denomination","serviceTimes","phone","website","pastorName","languages","ministries"];
/** Applies a claimed church's own edits in one write, then clears visitor proposals on those fields. */
const applyOwnerEdits=(churchId:string,fields:Record<string,string>,emailHash:string)=>
  applyListingEdits(churchId,fields,{allowed:OWNER_FIELDS,source:"church_owner",actor:{type:"church",id:ownerActorKey(emailHash)}});
/** One write for several fields at once. A reviewer (`reviewer`) can also empty a field and place the pin. */
async function applyListingEdits(churchId:string,fields:Record<string,string>,by:{allowed:string[];source:string;actor:ReviewActor;reviewer?:boolean}):Promise<{applied:string[];errors:{field:string;error:string}[];note?:string;church?:any}>{
  let note:string|undefined;
  const errors:{field:string;error:string}[]=[];const con:Record<string,any>={};
  for(const[field,raw]of Object.entries(fields)){
    if(!by.allowed.includes(field)){errors.push({field,error:"This field can't be changed here."});continue;}
    if(by.reviewer&&CLEARABLE_FIELDS.has(field)&&!String(raw).trim()){con[field]={approved:true,value:"",votes:0,needed:THR};continue;}
    const prepared=prepareSuggestion(churchId,field,raw);
    if(!prepared.ok){errors.push({field,error:prepared.error});continue;}
    let value=prepared.storeValue;
    if(field==="address"){
      const st=regionFromChurchId(churchId)||"";
      const parsed=parseAddressValue(value,st);
      const placed=by.reviewer&&parsed?.lat!=null&&parsed.lng!=null?{lat:parsed.lat,lng:parsed.lng}:null;
      let geo=placed??(parsed?await geocodeAddress(parsed.address,parsed.city,parsed.state):null);
      if(!geo&&by.reviewer&&parsed){
        // A reviewer may know a street the geocoder doesn't. Within the same city the pin can stay where it was.
        const rows=await getChurches(st);const ch=Array.isArray(rows)?rows.find((x:any)=>x.id===churchId):null;
        if(ch&&ch.lat!=null&&ch.lng!=null&&String(ch.city||"").trim().toLowerCase()===parsed.city.toLowerCase()){geo={lat:ch.lat,lng:ch.lng};note="The map couldn't find that street, so the pin stayed where it was.";}
      }
      if(!parsed||!geo||!coordsInRegion(geo.lat,geo.lng,st)){errors.push({field,error:"We couldn't find that address. Check the street and city."});continue;}
      parsed.lat=geo.lat;parsed.lng=geo.lng;value=JSON.stringify(parsed);
    }
    con[field]={approved:true,value,votes:0,needed:THR};
  }
  const names=Object.keys(con);
  if(!names.length)return{applied:[],errors};
  const applied=await applyApprovedCorrections(churchId,con,{source:by.source,actor:by.actor});
  if(!applied.updated)return{applied:[],errors:[...errors,{field:"listing",error:"This listing is no longer available."}]};
  await clearFieldProposals(churchId,names);
  if(applied.state&&applied.churches&&applied.corrections)await runDeferredIndexAndStats(applied.state,applied.churches,churchId,applied.corrections);
  return{applied:names,errors,church:applied.churches?.find((ch:any)=>ch.id===churchId),...(note?{note}:{})};
}
/** Applies a confirmed new contact email from the church itself and moves the claim to it. */
async function setOwnerEmail(churchId:string,email:string,fromHash:string):Promise<boolean>{
  const prepared=prepareSuggestion(churchId,"email",email);
  if(!prepared.ok)return false;
  const applied=await applyApprovedCorrections(churchId,{email:{approved:true,value:prepared.storeValue,votes:0,needed:THR}},{source:"church_owner",actor:{type:"church",id:ownerActorKey(fromHash)}});
  if(!applied.updated)return false;
  await writeClaim(churchId,await emailDigestOf(prepared.storeValue));
  await clearFieldProposals(churchId,["email"]);
  return true;
}
const emailDigestOf=async(email:string)=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(email.trim().toLowerCase())))).map(b=>b.toString(16).padStart(2,"0")).join("");
/** Proposals from others that are waiting for this claimed church, one row per field and value. */
async function pendingForOwner(ch:any):Promise<{field:string;value:string;votes:number;submittedAt:number;deadline:number;current:unknown;reviewVersion:string}[]>{
  const ex=await kv.get(`suggestions:${ch.id}`);
  if(!ex||!Array.isArray(ex.submissions))return[];
  const st=regionFromChurchId(ch.id);
  const groups=new Map<string,any[]>();
  for(const s of ex.submissions){if(!awaitingChurch(s))continue;const k=`${s.field}\u0000${s.value}`;groups.set(k,[...(groups.get(k)||[]),s]);}
  const out=[];
  for(const subs of groups.values()){
    const{field,value}=subs[0];
    out.push({field,value,votes:subs.length,submittedAt:Math.min(...subs.map((s:any)=>s.timestamp)),deadline:Math.max(...subs.map((s:any)=>s.ownerDeadline)),current:currentReviewValue(ch,field,st),reviewVersion:await proposalVersion(ex,field,currentReviewValue(ch,field,st))});
  }
  return out.sort((a,b)=>a.submittedAt-b.submittedAt);
}

registerEmailConfirmationRoutes(app, P, {
  rateLimit: c => ipRateLimit("email-confirmation", cip(c), 10, 3600000),
  save: async (id, times, address, actor) => {
    const prepared = prepareSuggestion(id, "serviceTimes", times);
    if (!prepared.ok) throw new Error("Invalid service times");
    if (address) {
      const proposal = await submitSuggestionCore({ churchId: id, field: "address", value: address, actorKey: actor, auditSource: "church_email_update" });
      if (!proposal.ok) throw new Error("Could not queue location correction");
    }
    const applied = await applyApprovedCorrections(id, { serviceTimes: { approved: true, value: prepared.storeValue } }, { source: "church_email_update" });
    if (!applied.updated) throw new Error("Church no longer available");
    // The church confirmed these times itself, so older visitor votes must not override them.
    await clearFieldProposals(id, ["serviceTimes"]);
    if (applied.state && applied.churches && applied.corrections) await runDeferredIndexAndStats(applied.state, applied.churches, id, applied.corrections);
    return prepared.storeValue;
  },
});

app.post(`${P}/suggestions`,async(c)=>{
  try{
    const ip=cip(c);const{churchId,field,value}=await c.req.json();
    if(typeof churchId!=="string"||typeof field!=="string")return c.json({error:"churchId and field are required"},400);
    if(!(await ipRateLimit("suggestion",ip,SUGGESTION_RATE_LIMIT,SUGGESTION_WINDOW_MS)))return c.json({error:"Too many suggestions. Please try again later."},429);
    const result=await submitSuggestionCore({churchId,field,value,actorKey:ip,auditSource:"suggestion"});
    if(!result.ok)return c.json({error:result.error},result.status);
    if(result.needsModeration){
      return c.json({success:true,field:result.field,consensus:result.consensus,allFields:result.allFields,applied:false,needsModeration:true,...(result.reviewBy?{reviewBy:result.reviewBy}:{})});
    }
    return c.json({success:true,field:result.field,consensus:result.consensus,allFields:result.allFields,applied:result.applied});
  }catch(e){return serverError(c,e);}
});

app.get(`${P}/suggestions/approved/:state`,async(c)=>{
  try{
    const st=c.req.param("state").toUpperCase();
    // getByPrefix returns array of values (not {key,value} pairs); include community-* church ids
    const [regular,community]=await Promise.all([kv.getByPrefix(`suggestions:${st}-`),kv.getByPrefix(`suggestions:community-${st}-`)]);
    const all=[...(Array.isArray(regular)?regular:[]),...(Array.isArray(community)?community:[])];
    const approved:Record<string,Record<string,string>>={};
    for(const entry of all){
      // entry IS the value object directly: {churchId, submissions: [...]}
      if(!entry||!Array.isArray(entry.submissions))continue;
      const id=entry.churchId||"";
      if(!id)continue;
      const con=consensus(entry.submissions);
      const corr:Record<string,string>={};
      for(const[f,d]of Object.entries(con)){if(!SENSITIVE_FIELDS.includes(f)&&(d as any).approved&&(d as any).value!==null)corr[f]=(d as any).value;}
      if(Object.keys(corr).length)approved[id]=corr;
    }
    return c.json({state:st,corrections:approved});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({state:c.req.param("state")?.toUpperCase()||"",corrections:{},error:SERVER_ERROR_MSG},500);}
});

app.get(`${P}/suggestions/pending/:state`,async(c)=>{
  try{
    const st=c.req.param("state").toUpperCase();
    const [regular,community]=await Promise.all([kv.getByPrefix(`suggestions:${st}-`),kv.getByPrefix(`suggestions:community-${st}-`)]);
    const all=[...(Array.isArray(regular)?regular:[]),...(Array.isArray(community)?community:[])];
    const pending:Array<{churchId:string;fields:Record<string,{votes:number;needed:number;topValue:string;submissions:{value:string;count:number}[]}>}>=[];
    const targets=new Set(all.filter((e:any)=>e?.churchId).map((e:any)=>e.churchId));
    const indexed=usesD1()?await indexedReviewView([st],targets,r=>getChurches(r)):null;
    const churches=indexed?indexed.churches:new Map((await getChurches(st)||[]).map((ch:any)=>[ch.id,ch]));
    for(const entry of all){
      if(!entry||!Array.isArray(entry.submissions)||!entry.churchId)continue;
      const con=consensus(entry.submissions);
      const pf:Record<string,any>={};
      const held=consensus(entry.submissions,{held:"only"});
      for(const f of VF){
        const d=held[f]?.votes>0?held[f]:con[f];
        const fd=d as any;
        // Sensitive fields count as approved at THR=1 but still wait for a moderator, and since they no
        // longer overlay onto listings this is the only sign visitors get that an edit was received.
        if(fd.votes>0&&(!fd.approved||SENSITIVE_FIELDS.includes(f)||held[f]?.votes>0)){
          if(suggestionAlreadySaved(entry,f,fd.value??fd.submissions?.[0]?.value,churches.get(entry.churchId)))continue;
          pf[f]={votes:fd.votes,needed:fd.needed,topValue:fd.submissions?.[0]?.value||"",submissions:fd.submissions||[]};
        }
      }
      if(Object.keys(pf).length)pending.push({churchId:entry.churchId,fields:pf});
    }
    return c.json({state:st,pending});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({state:c.req.param("state")?.toUpperCase()||"",pending:[],error:SERVER_ERROR_MSG},500);}
});

app.get(`${P}/suggestions/:churchId`,async(c)=>{
  try{
    const id=c.req.param("churchId");const data=(await kv.get(`suggestions:${id}`))||{submissions:[]};
    const subs=Array.isArray(data.submissions)?data.submissions:[];
    const con=consensus(subs);const ip=cip(c),my:Record<string,string>={};
    for(const s of subs){if(s.ip===ip)my[s.field]=s.value;}
    return c.json({churchId:id,consensus:con,myVotes:my,totalSubmissions:subs.length});
  }catch(e){return serverError(c,e);}
});

// ── Community-managed alerts (create/resolve by voting) ──
const ALERTS_ACTIVE_KEY="alerts:active";
const ALERTS_PROPOSALS_CREATE_KEY="alerts:proposals:create";
const ALERTS_PROPOSALS_RESOLVE_KEY="alerts:proposals:resolve";

const alertsActiveHandler=async(c:any)=>{
  try{
    const raw=await kv.get(ALERTS_ACTIVE_KEY);
    const list=Array.isArray(raw)?raw:[];
    const alerts=list.filter((a:any)=>!a.resolved).map((a:any)=>({id:a.id,shortLabel:a.shortLabel,description:a.description,resolved:!!a.resolved,createdAt:a.createdAt,source:a.source||"community"}));
    return c.json({alerts});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({alerts:[],error:SERVER_ERROR_MSG},500);}
};
app.get(`${P}/alerts/active`,alertsActiveHandler);
app.get("/alerts/active",alertsActiveHandler);

const alertsProposalsHandler=async(c:any)=>{
  try{
    const ip=cip(c);
    const createRaw=await kv.get(ALERTS_PROPOSALS_CREATE_KEY);
    const resolveRaw=await kv.get(ALERTS_PROPOSALS_RESOLVE_KEY);
    const createList=Array.isArray(createRaw)?createRaw:[];
    const resolveList=Array.isArray(resolveRaw)?resolveRaw:[];
    const create=createList.map((p:any)=>{
      const votes=Array.isArray(p.votes)?p.votes:[];
      const myVote=votes.some((v:any)=>v.ip===ip);
      return{id:p.id,shortLabel:p.shortLabel,description:p.description,votes:votes.length,needed:ALERT_THR,myVote,createdAt:p.createdAt};
    });
    const resolve=resolveList.map((p:any)=>{
      const votes=Array.isArray(p.votes)?p.votes:[];
      const myVote=votes.some((v:any)=>v.ip===ip);
      return{alertId:p.alertId,votes:votes.length,needed:ALERT_THR,myVote,createdAt:p.createdAt};
    });
    return c.json({create,resolve});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({create:[],resolve:[],error:SERVER_ERROR_MSG},500);}
};
app.get(`${P}/alerts/proposals`,alertsProposalsHandler);
app.get("/alerts/proposals",alertsProposalsHandler);

async function promoteCreateProposal(proposal:any,activeList:any[]):Promise<void>{
  const next={id:proposal.id,shortLabel:proposal.shortLabel,description:proposal.description,resolved:false,createdAt:proposal.createdAt||Date.now(),source:"community"};
  activeList.push(next);
  await kv.set(ALERTS_ACTIVE_KEY,activeList);
}

const alertsProposalsCreateHandler=async(c:any)=>{
  try{
    const ip=cip(c);const b=await c.req.json();
    const shortLabel=typeof b?.shortLabel==="string"?b.shortLabel.trim():"";const description=typeof b?.description==="string"?b.description.trim():"";
    if(!shortLabel||shortLabel.length<1)return c.json({error:"shortLabel required"},400);
    const id=crypto.randomUUID();
    const ts=Date.now();
    const createRaw=await kv.get(ALERTS_PROPOSALS_CREATE_KEY);const createList=Array.isArray(createRaw)?createRaw:[];
    const proposal={id,shortLabel,description,votes:[{ip,ts}],createdAt:ts};
    createList.push(proposal);await kv.set(ALERTS_PROPOSALS_CREATE_KEY,createList);
    const activeRaw=await kv.get(ALERTS_ACTIVE_KEY);const activeList=Array.isArray(activeRaw)?activeRaw:[];
    if(proposal.votes.length>=ALERT_THR){createList.pop();await kv.set(ALERTS_PROPOSALS_CREATE_KEY,createList);await promoteCreateProposal(proposal,activeList);}
    const createOut=createList.map((p:any)=>({id:p.id,shortLabel:p.shortLabel,description:p.description,votes:p.votes?.length??0,needed:ALERT_THR,myVote:p.votes?.some((v:any)=>v.ip===ip),createdAt:p.createdAt}));
    return c.json({success:true,proposals:{create:createOut},promoted:proposal.votes.length>=ALERT_THR});
  }catch(e){return serverError(c,e);}
};
app.post(`${P}/alerts/proposals/create`,alertsProposalsCreateHandler);
app.post("/alerts/proposals/create",alertsProposalsCreateHandler);

const alertsProposalsVoteHandler=async(c:any)=>{
  try{
    const ip=cip(c);const proposalId=c.req.param("id");
    const createRaw=await kv.get(ALERTS_PROPOSALS_CREATE_KEY);const createList=Array.isArray(createRaw)?createRaw:[];
    const idx=createList.findIndex((p:any)=>p.id===proposalId);if(idx<0)return c.json({error:"Proposal not found"},404);
    const p=createList[idx];if(!Array.isArray(p.votes))p.votes=[];if(p.votes.some((v:any)=>v.ip===ip))return c.json({success:true,alreadyVoted:true});
    p.votes.push({ip,ts:Date.now()});
    const activeRaw=await kv.get(ALERTS_ACTIVE_KEY);let activeList=Array.isArray(activeRaw)?activeRaw:[];
    if(p.votes.length>=ALERT_THR){createList.splice(idx,1);await kv.set(ALERTS_PROPOSALS_CREATE_KEY,createList);await promoteCreateProposal(p,activeList);}
    else{await kv.set(ALERTS_PROPOSALS_CREATE_KEY,createList);}
    const createOut=createList.map((x:any)=>({id:x.id,shortLabel:x.shortLabel,description:x.description,votes:x.votes?.length??0,needed:ALERT_THR,myVote:x.votes?.some((v:any)=>v.ip===ip),createdAt:x.createdAt}));
    const alerts=activeList.filter((a:any)=>!a.resolved).map((a:any)=>({id:a.id,shortLabel:a.shortLabel,description:a.description,resolved:!!a.resolved,createdAt:a.createdAt,source:a.source||"community"}));
    return c.json({success:true,proposals:{create:createOut},alerts,promoted:p.votes.length>=ALERT_THR});
  }catch(e){return serverError(c,e);}
};
app.post(`${P}/alerts/proposals/create/:id/vote`,alertsProposalsVoteHandler);
app.post("/alerts/proposals/create/:id/vote",alertsProposalsVoteHandler);

const alertsProposalsResolveHandler=async(c:any)=>{
  try{
    const ip=cip(c);const b=await c.req.json();
    const alertId=typeof b?.alertId==="string"?b.alertId.trim():"";if(!alertId)return c.json({error:"alertId required"},400);
    const ts=Date.now();
    const resolveRaw=await kv.get(ALERTS_PROPOSALS_RESOLVE_KEY);const resolveList=Array.isArray(resolveRaw)?resolveRaw:[];
    let r=resolveList.find((x:any)=>x.alertId===alertId);
    if(!r){r={alertId,votes:[{ip,ts}],createdAt:ts};resolveList.push(r);}else{if(!Array.isArray(r.votes))r.votes=[];if(r.votes.some((v:any)=>v.ip===ip))return c.json({success:true,alreadyVoted:true});r.votes.push({ip,ts});}
    const activeRaw=await kv.get(ALERTS_ACTIVE_KEY);const activeList=Array.isArray(activeRaw)?activeRaw:[];
    if(r.votes.length>=ALERT_THR){const ai=activeList.findIndex((a:any)=>a.id===alertId);if(ai>=0){activeList[ai].resolved=true;}resolveList.splice(resolveList.indexOf(r),1);await kv.set(ALERTS_PROPOSALS_RESOLVE_KEY,resolveList);await kv.set(ALERTS_ACTIVE_KEY,activeList);}
    else{await kv.set(ALERTS_PROPOSALS_RESOLVE_KEY,resolveList);}
    const alerts=activeList.filter((a:any)=>!a.resolved).map((a:any)=>({id:a.id,shortLabel:a.shortLabel,description:a.description,resolved:!!a.resolved,createdAt:a.createdAt,source:a.source||"community"}));
    const resolveOut=resolveList.map((x:any)=>({alertId:x.alertId,votes:x.votes?.length??0,needed:ALERT_THR,myVote:x.votes?.some((v:any)=>v.ip===ip),createdAt:x.createdAt}));
    return c.json({success:true,alerts,proposals:{resolve:resolveOut}});
  }catch(e){return serverError(c,e);}
};
app.post(`${P}/alerts/proposals/resolve`,alertsProposalsResolveHandler);
app.post("/alerts/proposals/resolve",alertsProposalsResolveHandler);

type AddChurchInput={name:unknown;address?:unknown;city?:unknown;postcode?:unknown;state:unknown;lat:unknown;lng:unknown;attendance?:unknown;denomination?:unknown;website?:unknown;serviceTimes?:unknown;languages?:unknown;ministries?:unknown;pastorName?:unknown;phone?:unknown;email?:unknown;confirmAdd?:unknown};
type AddChurchResult=
  |{kind:"error";status:number;error:string}
  |{kind:"similar";similar:any[]}
  |{kind:"pendingDup";church:any}
  |{kind:"mainDup";existingChurch:{id:string;shortId:string;name:string;city:string;state:string}}
  |{kind:"added";church:any;mainChurch:any};
/** Shared add-church path for the site form and Lookup. Duplicate check, rate limit (only once the input
 *  is valid and has no near-duplicates), then the church goes live. actorKey is the vote/rate identity. */
async function addChurchCore(b:AddChurchInput,actor:{actorKey:string;auditSource:string;reviewer?:boolean}):Promise<AddChurchResult>{
  const ip=actor.actorKey;
  const err=(error:string,status=400):AddChurchResult=>({kind:"error",status,error});
  const str=(v:unknown,max:number)=>(typeof v==="string"||typeof v==="number")?String(v).trim().slice(0,max):"";
  const{name,state,lat,lng,attendance,serviceTimes,confirmAdd}=b as any;
  const addr=str(b.address,300),ci=str(b.city,120),denomination=str(b.denomination,80),pastorName=str(b.pastorName,120),phone=str(b.phone,40);
  const postcode=str(b.postcode,20);
  const email=str(b.email,254);
  if(email&&!EMAIL_RE.test(email))return err("Invalid email address");
  const website=normalizeWebsite(str(b.website,300));
  if(website===null)return err("Website must be an http(s) link");
  const languages=cleanStringList(b.languages),ministries=cleanStringList(b.ministries);
  if(!name||typeof name!=="string"||name.trim().length<2)return err("Name required");
  if(name.trim().length>120)return err("Name is too long (max 120 characters)");
  const nameSpam=spamReason("name",name)||spamReason("pastorName",pastorName);
  if(nameSpam)return err(`This listing can't be added: ${nameSpam}`);
  const st=String(state||"").toUpperCase().trim();
  if(!isValidRegion(st)||!gS(st))return err("Invalid region");
  const cc=regionCountry(st);
  const pLat=parseFloat(lat as any),pLng=parseFloat(lng as any);
  if(isNaN(pLat)||isNaN(pLng)||!coordsInRegion(pLat,pLng,st))return err("Valid coordinates required for this region");
  const att=Math.max(1,Math.min(parseInt(attendance as any)||50,50000));
  const rawDenom=(denomination??"").trim();
  if(rawDenom&&isBlockedDenomination(rawDenom))return err("Denomination not supported");
  const mainChurches=(await getChurches(st))||[];
  if(!confirmAdd){
    const similar=findSimilarChurchesServer(name.trim(),pLat,pLng,String(ci||""),st,Array.isArray(mainChurches)?mainChurches:[],addr);
    if(similar.length){
      return{kind:"similar",similar:similar.map((ch:any)=>({
        id:ch.id,
        shortId:ch.shortId||toShortId(ch.id,ch.state||st,ch.shortId),
        name:ch.name,
        city:ch.city,
        state:ch.state||st,
        country:cc,
        address:ch.address||"",
        denomination:ch.denomination||"",
        lat:ch.lat,
        lng:ch.lng,
        ...(ch.matchReasons?{reasons:ch.matchReasons}:{}),
        ...(ch.distanceM!=null?{distanceM:ch.distanceM}:{}),
      }))};
    }
  }
  const rlKey=`ratelimit:add-church:${ip}`;
  const raw=await kv.get(rlKey);
  const now=Date.now();
  const data=(!raw||(now-(raw.windowStart||0))>ADD_CHURCH_WINDOW_MS)?{count:1,windowStart:now}:{count:(raw.count||0)+1,windowStart:raw.windowStart||now};
  if(data.count>ADD_CHURCH_RATE_LIMIT&&!actor.reviewer)return err("Too many church submissions. Please try again later.",429);
  await kv.set(rlKey,data);
  const id=cc==="US"
    ?`community-${st}-${Date.now()}-${Math.random().toString(36).slice(2,8)}`
    :`community-${cc}-${st}-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
  const existingShortIds=new Set((mainChurches as any[]).map((c:any)=>c.shortId||toShortId(c.id,c.state||st)));
  let shortId:string;do{shortId=Math.floor(10000000+Math.random()*90000000).toString();}while(existingShortIds.has(shortId));
  const store=(await getPending(st))||{churches:[]};
  const dup=store.churches.find((ch:any)=>String(ch.name||"").trim().toLowerCase()===name.trim().toLowerCase()&&Math.abs(ch.lat-pLat)<0.001&&Math.abs(ch.lng-pLng)<0.001);
  if(dup){if(!dup.verifications.some((v:any)=>v.ip===ip)){dup.verifications.push({ip,timestamp:Date.now()});if(dup.verifications.length>=THR)dup.approved=true;await setPending(st,store);}return{kind:"pendingDup",church:dup};}
  const mainDup=Array.isArray(mainChurches)&&(mainChurches as any[]).find((ch:any)=>(ch.name||"").trim().toLowerCase()===name.trim().toLowerCase()&&Math.abs((ch.lat||0)-pLat)<0.001&&Math.abs((ch.lng||0)-pLng)<0.001);
  if(mainDup){return{kind:"mainDup",existingChurch:{id:mainDup.id,shortId:mainDup.shortId,name:mainDup.name,city:mainDup.city,state:mainDup.state||st}};}
  const normalizedSvc=normalizeServiceTimes(serviceTimes as any)||undefined;
  const nc={id,shortId,name:name.trim(),address:(addr||"").trim(),city:(ci||"").trim(),postcode:postcode||undefined,state:st,country:cc,lat:pLat,lng:pLng,denomination:(rawDenom||"Unknown"),attendance:att,website:(website||"").trim(),serviceTimes:normalizedSvc,languages:Array.isArray(languages)&&languages.length?languages:undefined,ministries:Array.isArray(ministries)&&ministries.length?ministries:undefined,pastorName:(pastorName||"").trim()||undefined,phone:normalizePhone(phone||"",cc)||undefined,submittedByIp:ip,submittedAt:Date.now(),approved:true,verifications:[{ip,timestamp:Date.now()}]};
  store.churches.push(nc);await setPending(st,store);
  const churchForMain={id,shortId,name:nc.name,address:nc.address,city:nc.city,postcode:nc.postcode,state:st,country:cc,lat:pLat,lng:pLng,denomination:nc.denomination,attendance:att,website:nc.website,serviceTimes:nc.serviceTimes,languages:nc.languages,ministries:nc.ministries,pastorName:nc.pastorName,phone:nc.phone,lastVerified:Date.now()};
  // The listing email receives church sign-in links, so an adder-supplied address waits for review.
  if(email)await kv.set(`suggestions:${id}`,{churchId:id,submissions:[{ip,field:"email",value:email.trim(),timestamp:Date.now(),source:actor.auditSource,needsModeration:true}]});
  if(Array.isArray(mainChurches)){mainChurches.push(churchForMain);await setChurches(st,mainChurches);await writeIdx(st,mainChurches);await invalidateReviewStatsCache();await queueChurch(churchForMain);void recordChurchAudit({church_id:id,church_name:nc.name,church_city_state:[nc.city,st].filter(Boolean).join(", "),state:st,action:"church_added",new_value:{name:nc.name,city:nc.city,state:st,denomination:nc.denomination},source:actor.auditSource},{hashIp:ip});}
  return{kind:"added",church:nc,mainChurch:churchForMain};
}

/** Address for a point picked on the map ("add a church here"). */
app.get(`${P}/geocode/reverse`,async(c)=>{
  const lat=Number(c.req.query("lat")),lng=Number(c.req.query("lng"));
  if(!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)return c.json({error:"Valid lat and lng required"},400);
  try{
    if(!(await ipRateLimit("reverse-geocode",cip(c),30,3600000)))return c.json({error:"Too many lookups. Please try again later."},429);
    const r=await reverseGeocode(lat,lng);
    if(r==="busy"){c.header("Retry-After","1");return c.json({error:"busy"},503);}
    if(!r)return c.json({error:"No address found here"},404);
    return c.json(r);
  }catch{return c.json({error:"Address lookup is unavailable right now."},503);}
});

app.post(`${P}/churches/add`,async(c)=>{
  try{
    const ip=cip(c);const b=await c.req.json();
    if(!b||typeof b!=="object")return c.json({error:"Invalid request body"},400);
    const r=await addChurchCore(b,{actorKey:ip,auditSource:"community_add"});
    switch(r.kind){
      case "error":return c.json({error:r.error},r.status as any);
      case "similar":return c.json({needsConfirmation:true,similar:r.similar});
      case "pendingDup":return c.json({success:true,church:r.church,isDuplicate:true});
      case "mainDup":return c.json({success:true,isDuplicate:true,existingChurch:r.existingChurch});
      case "added":return c.json({success:true,church:r.church});
    }
  }catch(e){return serverError(c,e);}
});

app.get(`${P}/churches/pending/:state`,async(c)=>{
  try{
    const st=c.req.param("state").toUpperCase(),ip=cip(c);
    const store=(await getPending(st))||{churches:[]};
    const churches=Array.isArray(store.churches)?store.churches:[];
    return c.json({state:st,churches:churches.map((ch:any)=>({id:ch.id,name:ch.name,address:ch.address,city:ch.city,state:ch.state,lat:ch.lat,lng:ch.lng,denomination:ch.denomination,attendance:ch.attendance,website:ch.website,approved:ch.approved,verificationCount:Array.isArray(ch.verifications)?ch.verifications.length:0,needed:THR,myVerification:Array.isArray(ch.verifications)&&ch.verifications.some((v:any)=>v.ip===ip),submittedAt:ch.submittedAt}))});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({state:c.req.param("state")?.toUpperCase()||"",churches:[],error:SERVER_ERROR_MSG},500);}
});

app.post(`${P}/churches/verify/:pendingId`,async(c)=>{
  try{
    const ip=cip(c),pid=c.req.param("pendingId");
    const parts=pid.split("-");if(parts.length<3||parts[0]!=="community")return c.json({error:"Invalid ID"},400);
    const store=(await getPending(parts[1]))||{churches:[]};
    const churches=Array.isArray(store.churches)?store.churches:[];
    const ch=churches.find((x:any)=>x.id===pid);if(!ch)return c.json({error:"Not found"},404);
    if(!Array.isArray(ch.verifications))ch.verifications=[];
    if(ch.verifications.some((v:any)=>v.ip===ip))return c.json({success:true,alreadyVerified:true});
    ch.verifications.push({ip,timestamp:Date.now()});if(ch.verifications.length>=THR)ch.approved=true;
    await setPending(parts[1],store);
    return c.json({success:true,church:{...ch,verificationCount:ch.verifications.length,needed:THR,myVerification:true}});
  }catch(e){return serverError(c,e);}
});

// ── Confirm data & Community stats ──

app.post(`${P}/churches/confirm/:churchId`,async(c)=>{
  try{
    const ip=cip(c);const churchId=c.req.param("churchId");
    const rlKey=`ratelimit:confirm:${ip}`;
    const raw=await kv.get(rlKey);
    const now=Date.now();
    const data=(!raw||(now-(raw.windowStart||0))>CONFIRM_WINDOW_MS)?{count:1,windowStart:now}:{count:(raw.count||0)+1,windowStart:raw.windowStart||now};
    if(data.count>CONFIRM_RATE_LIMIT)return c.json({error:"Too many confirmations. Please try again later."},429);
    await kv.set(rlKey,data);
    const result=await confirmChurchCore({churchId,actorKey:ip,auditSource:"confirm"});
    if(!result.ok)return c.json({error:result.error},result.status);
    if(result.alreadyConfirmed)return c.json({success:true,alreadyConfirmed:true});
    return c.json({success:true,totalConfirmations:result.totalConfirmations});
  }catch(e){return serverError(c,e);}
});

/** Top states by distinct churches with ≥1 applied correction in the last `days` (from corrections tail; list capped at 500). */
function topStatesTrendingFromCorrections(corrections:unknown[],days:number):{abbrev:string;uniqueChurches:number}[]{
  const cutoff=Date.now()-days*86400000;
  const byState=new Map<string,Set<string>>();
  for(const h of corrections){
    const entry=h as {churchId?:string;appliedAt?:number};
    if(!entry||typeof entry.appliedAt!=="number"||entry.appliedAt<cutoff)continue;
    const cid=String(entry.churchId||"");
    const st=stateFromChurchId(cid);
    if(!st)continue;
    const key=cid.toUpperCase();
    let set=byState.get(st);
    if(!set){set=new Set();byState.set(st,set);}
    set.add(key);
  }
  return [...byState.entries()]
    .map(([abbrev,set])=>({abbrev,uniqueChurches:set.size}))
    .sort((a,b)=>b.uniqueChurches-a.uniqueChurches)
    .slice(0,3);
}

app.get(`${P}/community/stats`,async(c)=>{
  try{
    const state=(c.req.query("state")||"").toString().toUpperCase();
    const stats=(await kv.get("community:stats"))||{totalCorrections:0,churchesImproved:[],totalConfirmations:0,corrections:[],lastUpdated:null};
    const corrections=Array.isArray(stats.corrections)?stats.corrections:[];
    const improved=Array.isArray(stats.churchesImproved)?stats.churchesImproved:[];
    if(state&&isValidRegion(state)){
      const prefix1=state+"-";const prefix2="community-"+state+"-";
      const match=(id: string)=>{const u=String(id||"").toUpperCase();return u.startsWith(prefix1)||u.startsWith(prefix2.toUpperCase());};
      const stateCorrections=corrections.filter((h: any)=>h&&match(String(h.churchId||"")));
      const stateImproved=improved.filter((id: string)=>match(String(id)));
      return c.json({totalCorrections:stateCorrections.length,churchesImproved:stateImproved.length,totalConfirmations:0,lastUpdated:stats.lastUpdated});
    }
    return c.json({totalCorrections:stats.totalCorrections||0,churchesImproved:improved.length,totalConfirmations:stats.totalConfirmations||0,lastUpdated:stats.lastUpdated,topStatesTrending30d:topStatesTrendingFromCorrections(corrections,30)});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({totalCorrections:0,churchesImproved:0,totalConfirmations:0,topStatesTrending30d:[],error:SERVER_ERROR_MSG},500);}
});

app.get(`${P}/community/history/:churchId`,async(c)=>{
  try{
    const churchId=c.req.param("churchId");const stats=(await kv.get("community:stats"))||{corrections:[]};
    const history=Array.isArray(stats.corrections)?stats.corrections.filter((h:any)=>h.churchId===churchId):[];
    return c.json({churchId,history});
  }catch(e){console.error(`${c.req.method} ${c.req.path} failed:`,e);return c.json({churchId:c.req.param("churchId"),history:[],error:SERVER_ERROR_MSG},500);}
});

// ── Monthly impact snapshots (reporting) ──
function communityStatsByState(stats:any,states:string[]):Record<string,{totalCorrections:number;churchesImproved:number}>{
  const corrections=Array.isArray(stats?.corrections)?stats.corrections:[];
  const improved=Array.isArray(stats?.churchesImproved)?stats.churchesImproved:[];
  const byState:Record<string,{totalCorrections:number;churchesImproved:number}>={};
  for(const st of states){
    const prefix1=st+"-";const prefix2="community-"+st+"-";
    const match=(id:string)=>{const u=String(id||"").toUpperCase();return u.startsWith(prefix1)||u.startsWith(prefix2.toUpperCase());};
    byState[st]={totalCorrections:corrections.filter((h:any)=>h&&match(String(h.churchId||""))).length,churchesImproved:improved.filter((id:string)=>match(String(id))).length};
  }
  return byState;
}
function countApprovedFieldsInConsensus(con:Record<string,any>):number{
  let n=0;
  for(const d of Object.values(con)){
    const fd=d as {approved?:boolean;value?:unknown};
    if(fd&&fd.approved&&fd.value!==null&&fd.value!==undefined)n++;
  }
  return n;
}
/** Per church id (uppercase): number of consensus-approved suggestion fields — not limited to global corrections history tail */
async function approvedCorrectionFieldsByChurchForState(st:string):Promise<Record<string,number>>{
  const byChurch:Record<string,number>={};
  const take=(arr:unknown)=>{
    if(!Array.isArray(arr))return;
    for(const entry of arr as any[]){
      if(!entry||!Array.isArray(entry.submissions)||!entry.churchId)continue;
      const con=consensus(entry.submissions);
      const n=countApprovedFieldsInConsensus(con);
      if(n<1)continue;
      byChurch[String(entry.churchId).toUpperCase()]=n;
    }
  };
  take(await kv.getByPrefix(`suggestions:${st}-`));
  take(await kv.getByPrefix(`suggestions:community-${st}-`));
  return byChurch;
}
function statePopulation(abbrev:string):number{
  if(abbrev==="MD")return (POP["MD"]||0)+(POP["DC"]||0);
  return POP[abbrev]||0;
}
app.post(`${P}/internal/monthly-stats`,async(c)=>{
  try{
    const secret=env("MONTHLY_STATS_SECRET")||env("TWITTER_WEBHOOK_SECRET")||"";
    const body=await c.req.json().catch(()=>({}));
    if(!secret||body?.secret!==secret)return c.json({error:"Unauthorized"},401);
    const monthParam=(body.month||"").toString().trim()||new Date().toISOString().slice(0,7);
    const m=monthParam.match(/^(\d{4})-(\d{2})$/);
    const monthDate=m?`${m[1]}-${m[2]}-01`:new Date().toISOString().slice(0,7)+"-01";
    if(body.baseline&&typeof body.baseline==="object"){
      const pct=Number(body.baseline.pct_needs_review);
      await upsertMonthlyRows([{month:monthDate,state_abbrev:"",total_churches:body.baseline.total_churches??0,total_needs_review:body.baseline.total_needs_review??0,pct_needs_review:Number.isFinite(pct)?pct:74,missing_address:0,missing_service_times:0,missing_denomination:0,total_corrections:0,churches_improved:0,population:null,people_per_church:null,churches_per_10k:null}]);
      return c.json({ok:true,month:monthDate,baseline:true});
    }
    const review=await computeReviewStats();
    const commStats=(await kv.get("community:stats"))||{totalCorrections:0,churchesImproved:[],corrections:[]};
    const commByState=communityStatsByState(commStats,Object.keys(review.states));
    const improvedTotal=Array.isArray(commStats.churchesImproved)?commStats.churchesImproved.length:0;
    const rows:Array<{month:string;state_abbrev:string;total_churches:number;total_needs_review:number;pct_needs_review:number;missing_address:number;missing_service_times:number;missing_denomination:number;total_corrections:number;churches_improved:number;population:number|null;people_per_church:number|null;churches_per_10k:number|null}>=[];
    const totalPop=Object.keys(POP).reduce((s,k)=>(k==="DC"?s:s+(POP[k]||0)),0);
    const nationalPeoplePer=review.totalChurches>0&&totalPop>0?Math.round(totalPop/review.totalChurches):null;
    const nationalChurchesPer10k=review.totalChurches>0&&totalPop>0?(review.totalChurches/totalPop)*10000:null;
    // Legacy snapshot columns: missing_service_times / missing_denomination store missing phone / email counts.
    rows.push({month:monthDate,state_abbrev:"",total_churches:review.totalChurches,total_needs_review:review.totalNeedsReview,pct_needs_review:review.percentage,missing_address:review.missingAddress,missing_service_times:review.missingPhone,missing_denomination:review.missingEmail,total_corrections:commStats.totalCorrections||0,churches_improved:improvedTotal,population:totalPop,people_per_church:nationalPeoplePer,churches_per_10k:nationalChurchesPer10k});
    for(const [st,data] of Object.entries(review.states)){
      const comm=commByState[st]||{totalCorrections:0,churchesImproved:0};
      const pop=statePopulation(st);
      const peoplePer=pop>0&&data.total>0?Math.round(pop/data.total):null;
      const per10k=pop>0&&data.total>0?(data.total/pop)*10000:null;
      rows.push({month:monthDate,state_abbrev:st,total_churches:data.total,total_needs_review:data.needsReview,pct_needs_review:data.total>0?Math.round((data.needsReview/data.total)*1000)/10:0,missing_address:data.missingAddress,missing_service_times:data.missingPhone,missing_denomination:data.missingEmail,total_corrections:comm.totalCorrections,churches_improved:comm.churchesImproved,population:pop||null,people_per_church:peoplePer,churches_per_10k:per10k});
    }
    await upsertMonthlyRows(rows);
    return c.json({ok:true,month:monthDate,rows:rows.length});
  }catch(e){return serverError(c,e);}
});
app.get(`${P}/monthly-stats`,async(c)=>{
  try{
    const month=c.req.query("month");
    const state=c.req.query("state");
    const from=c.req.query("from");
    const to=c.req.query("to");
    const monthDate=(v?:string)=>{const m=(v||"").match(/^\d{4}-\d{2}$/);return m?`${m[0]}-01`:undefined;};
    const rows=await queryMonthlyRows({month:monthDate(month),state:state&&isValidRegion(state)?state.toUpperCase():undefined,from:monthDate(from),to:monthDate(to)});
    return c.json({rows});
  }catch(e){return serverError(c,e);}
});

// ── Moderator endpoints ──
const US_STATES_LIST=["AL","AK","AZ","AR","CA","CO","CT","DE","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD","MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC","SD","TN","TX","UT","VT","VA","WA","WV","WI","WY","DC"];
const MODERATE_BATCH=10;
function normForCompare(s:string|null|undefined):string{if(s==null)return "";return String(s).trim().replace(/\s+/g," ");}
function valuesMatchForReview(field:string,current:string|null,proposed:string):boolean{
  const a=normForCompare(current);const b=normForCompare(proposed);
  if(!a&&!b)return true;
  if(field==="website")return a.toLowerCase()===b.toLowerCase();
  return a===b;
}
/** Previously accepted votes are history, not a new pending decision. Keep auto-applied changes
 * with a saved previous value visible until a moderator reviews them, matching the review queue. */
function suggestionAlreadySaved(entry:any,field:string,value:unknown,church:any):boolean{
  if(!church||field==="reportRelocated"||value==null)return false;
  const previous=entry.previousValues?.[field];
  if(previous!=null&&String(previous).trim()!=="")return false;
  let proposed=String(value);
  const current=field==="address"?[church.address,church.city,church.state].filter(Boolean).join(", "):String(church[field]??"");
  if(field==="address"&&proposed.trim().startsWith("{")){
    try{const address=JSON.parse(proposed);proposed=[address.address,address.city,address.state].map(v=>String(v??"").trim()).filter(Boolean).join(", ");}catch{}
  }
  return valuesMatchForReview(field,current,proposed);
}

/** Lookup tools behind a field's submissions, as they declared themselves (source lookup:{client}). */
function lookupClients(subs:any[],field:string):string[]{
  const out=new Set<string>();
  for(const s of subs){if(s.field===field&&typeof s.source==="string"&&s.source.startsWith("lookup:"))out.add(s.source.slice(7));}
  return[...out];
}

/** Sensitive fields plus held replacements from every contribution source. */
/** True while a proposal on a claimed church is still waiting for the church to answer. */
const awaitingChurch=(s:any,now=Date.now())=>s?.reviewBy==="church"&&typeof s.ownerDeadline==="number"&&s.ownerDeadline>now;
function reviewConsensus(allSubs:any[],now=Date.now()):Array<[string,any]>{
  const subs=allSubs.filter((s:any)=>!awaitingChurch(s,now));
  const con=consensus(subs);
  const heldCon=consensus(subs,{held:"only"});
  return[
    ...SENSITIVE_FIELDS.map((f)=>[f,heldCon[f]?.votes>0?heldCon[f]:con[f]] as [string,any]),
    ...VF.filter((f)=>!SENSITIVE_FIELDS.includes(f)).map((f)=>[f,heldCon[f]] as [string,any]),
  ];
}
/** Every region that can hold a pending add or a re-verify listing: populated regions plus the US states. */
async function moderationRegions():Promise<string[]>{
  const meta=await getMeta();
  const out=new Set<string>(US_STATES_LIST);
  for(const{abbrev}of listPopulated(meta?.stateCounts||{}))if(isValidRegion(abbrev))out.add(abbrev);
  return[...out];
}

const moderatePendingHandler=async(c:any)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const pendingSuggestions:any[]=[];
    const allSuggestions=await kv.getByPrefix("suggestions:");
    const statesNeeded=new Set<string>();
    if(Array.isArray(allSuggestions)){
      for(const entry of allSuggestions){
        if(!entry||!Array.isArray(entry.submissions)||!entry.churchId)continue;
        for(const[,d]of reviewConsensus(entry.submissions)){
          if(d&&d.votes>0&&d.value!==null){
            const st=regionFromChurchId(entry.churchId);
            if(st&&isValidRegion(st))statesNeeded.add(st);
          }
        }
      }
    }
    const neededIds=new Set<string>();
    for(const entry of Array.isArray(allSuggestions)?allSuggestions:[]){if(entry?.churchId&&reviewConsensus(entry.submissions??[]).some(([,d])=>d?.votes>0&&d.value!==null))neededIds.add(entry.churchId);}
    const indexed=usesD1()?await indexedReviewView(await moderationRegions(),neededIds,st=>getChurches(st)):null;
    const regionList=indexed?[]:[...statesNeeded];
    const churchKeys=regionList.map(st=>churchesKey(regionCountry(st),st));
    const churchesByState=new Map<string,any[]>();
    for(let i=0;i<churchKeys.length;i+=MODERATE_BATCH){
      const batch=churchKeys.slice(i,i+MODERATE_BATCH);
      const regionBatch=regionList.slice(i,i+MODERATE_BATCH);
      const values=await kv.mget(batch);
      for(let j=0;j<batch.length;j++){
        if(Array.isArray(values[j]))churchesByState.set(regionBatch[j],values[j]);
      }
    }
    // SENSITIVE_FIELDS includes name, website, address, reportClosed/Duplicate/OutOfScope/Relocated, homeCampusId. Entries are only skipped when proposed matches current (per valuesMatchForReview).
    if(Array.isArray(allSuggestions)){
      for(const entry of allSuggestions){
        if(!entry||!Array.isArray(entry.submissions)||!entry.churchId)continue;
        for(const[f,d]of reviewConsensus(entry.submissions)){
          if(d&&d.votes>0&&d.value!==null){
            const st=regionFromChurchId(entry.churchId);
            let currentValue:string|null=null;
            let ch:any=indexed?.churches.get(entry.churchId)??null;
            if(indexed&&ch){currentValue=f==="address"||f==="reportRelocated"?[ch.address,ch.city,ch.state].filter(Boolean).join(", "):String(ch[f]||"");}
            if(!indexed&&st&&isValidRegion(st)){
              const churches=churchesByState.get(st);
              if(Array.isArray(churches)){ch=churches.find((x:any)=>x.id===entry.churchId);if(ch){if(f==="address"||f==="reportRelocated")currentValue=[ch.address,ch.city,ch.state].filter(Boolean).join(", ");else if(f==="name")currentValue=String(ch.name??"");else if(f==="website")currentValue=String(ch.website??"");else currentValue=String(ch[f]||"");}}
            }
            let proposedForMatch=d.value;
            if((f==="address"||f==="reportRelocated")&&String(d.value).trim().startsWith("{")){try{const o=JSON.parse(d.value)as Record<string,unknown>;proposedForMatch=[o.address,o.city,o.state].map((x:unknown)=>String(x??"").trim()).filter(Boolean).join(", ");}catch(_){}}
            // Relocate reports always need review — never skip as "already matches current address".
            let alreadyApplied=false;
            if(f!=="reportRelocated"&&valuesMatchForReview(f,currentValue,proposedForMatch)){
              const storedPrev=(entry as any).previousValues?.[f];
              if(storedPrev!=null&&String(storedPrev).trim()!==""){currentValue=String(storedPrev);alreadyApplied=true;}
              else continue;
            }
            pendingSuggestions.push({churchId:entry.churchId,field:f,proposedValue:d.value,currentValue,churchName:ch?.name,churchCity:ch?.city,churchState:ch?.state,churchShortId:ch?.shortId,votes:d.votes,submissions:d.submissions||[],clients:lookupClients(entry.submissions,f),alreadyApplied,relocatedTo:ch?.relocatedTo,listingStatus:ch?.listingStatus,reviewVersion:await proposalVersion(entry,f,currentReviewValue(ch,f,st))});
          }
        }
      }
    }
    const pendingChurches:any[]=[];
    const pendingReverifyChurches:any[]=[];
    if(indexed){
      const seen=new Map<string,any>();
      for(const store of await kv.getByPrefix("pending-churches:")){for(const ch of Array.isArray(store?.churches)?store.churches:[]){const old=seen.get(ch.id);seen.set(ch.id,{...ch,approved:!!(ch.approved||old?.approved),state:ch.state||regionFromChurchId(ch.id)});}}
      pendingChurches.push(...[...seen.values()].filter(ch=>!ch.approved));
      pendingReverifyChurches.push(...indexed.reverify.map(ch=>({churchId:ch.id,shortId:ch.shortId,name:ch.name,city:ch.city,state:ch.state,address:ch.address||"",relocatedTo:ch.relocatedTo,listingStatus:ch.listingStatus})));
    }
    const modRegions=indexed?[]:await moderationRegions();
    for(let i=0;i<modRegions.length;i+=MODERATE_BATCH){
      const batch=modRegions.slice(i,i+MODERATE_BATCH);
      const pendingKeys=batch.map(st=>`pending-churches:${regionCountry(st)}:${st}`);
      const churchKeysBatch=batch.map(st=>churchesKey(regionCountry(st),st));
      const [pendingValues,churchValues]=await Promise.all([kv.mget(pendingKeys),kv.mget(churchKeysBatch)]);
      for(let j=0;j<batch.length;j++){
        const store=pendingValues[j];
        const st=batch[j];
        if(store&&Array.isArray(store.churches)){
          for(const ch of store.churches){if(!ch.approved)pendingChurches.push({...ch,state:st});}
        }
        const churches=churchValues[j];
        if(Array.isArray(churches)){
          for(const ch of churches){
            if(ch?.listingStatus==="pending_reverify"){
              pendingReverifyChurches.push({
                churchId:ch.id,
                shortId:ch.shortId,
                name:ch.name,
                city:ch.city,
                state:ch.state||st,
                address:ch.address||"",
                relocatedTo:ch.relocatedTo,
                listingStatus:ch.listingStatus,
              });
            }
          }
        }
      }
    }
    const modKey=getModKey(c);
    const globalRaw=await kv.get(IN_REVIEW_GLOBAL_KEY);
    const globalSugs=Array.isArray(globalRaw?.suggestions)?globalRaw.suggestions:[];
    const globalChs=Array.isArray(globalRaw?.churches)?globalRaw.churches:[];
    const myHash=modKey?modKeyHash(modKey):"";
    const inReviewSuggestions=globalSugs.map((s:any)=>({churchId:s.churchId,field:s.field,byMe:s.modKeyHash===myHash}));
    const inReviewChurches=globalChs.map((c:any)=>({churchId:c.churchId,byMe:c.modKeyHash===myHash}));
    // The engine's latest decision is shown next to each item; in enforce mode, items it is still working on stay out of the queue.
    let queueSuggestions=pendingSuggestions;
    if(usesD1()&&pendingSuggestions.length){
      const config=await getModerationConfig();
      const ids=pendingSuggestions.map((s:any)=>`${s.churchId}|${s.field}`);
      const decisions=await latestDecisions(ids);
      const stages=new Map<string,string>();
      for(let i=0;i<ids.length;i+=50){const chunk=ids.slice(i,i+50);const{results}=await getD1().prepare(`SELECT id,stage FROM moderation_items WHERE id IN (${chunk.map((_,j)=>`?${j+1}`).join(",")})`).bind(...chunk).all();for(const r of (results||[]) as any[])stages.set(r.id,r.stage);}
      queueSuggestions=pendingSuggestions.map((s:any)=>({...s,engine:decisions.get(`${s.churchId}|${s.field}`)??null})).filter((s:any)=>!(config.mode==="enforce"&&config.enforceFields.includes(s.field)&&["engine","wait","posthoc"].includes(stages.get(`${s.churchId}|${s.field}`)||"")));
    }
    return c.json({pendingSuggestions:queueSuggestions,pendingChurches,pendingReverifyChurches,inReviewSuggestions,inReviewChurches});
  }catch(e){return serverError(c,e);}
};
// Index-only maintenance avoids rebuilding every public file merely to seed moderation metadata.
app.post(`${P}/moderate/review-index/backfill`,async(c)=>{
 try{
  if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
  if(!usesD1())return c.json({error:"Review indexing requires D1"},503);
  const offsetRaw=c.req.query("offset")??"0";
  if(!/^\d+$/.test(offsetRaw))return c.json({error:"Invalid offset"},400);
  const regions=await moderationRegions(),offset=Number(offsetRaw),region=regions[offset];
  if(!region)return c.json({regions:[],next:null,total:regions.length});
  if(await reviewIndexCurrent(region))return c.json({regions:[{region,ready:true,unchanged:true}],next:offset+1<regions.length?offset+1:null,total:regions.length});
  const churches=await getChurches(region);
  const ready=await refreshReviewIndex(region,Array.isArray(churches)?churches:[]);
  return c.json({regions:[{region,ready,churchCount:Array.isArray(churches)?churches.length:0}],next:offset+1<regions.length?offset+1:null,total:regions.length});
 }catch(e){return serverError(c,e);}
});
app.get(`${P}/moderate/pending`,moderatePendingHandler);
app.get("/moderate/pending",moderatePendingHandler);

async function removeFromInReviewKV(modKey:string,type:string,churchId:string,field?:string):Promise<void>{
  const key=inReviewKVKey(modKey);
  const raw=await kv.get(key)||{suggestions:[],churches:[]};
  const suggestions=Array.isArray(raw.suggestions)?raw.suggestions:[];
  const churches=Array.isArray(raw.churches)?raw.churches:[];
  const mh=modKeyHash(modKey);
  if(type==="suggestion"&&field!==undefined){
    const next=suggestions.filter((s:any)=>!(s.churchId===churchId&&s.field===field));
    if(next.length!==suggestions.length)await kv.set(key,{suggestions:next,churches});
  }else if(type==="church"){
    const next=churches.filter((id:string)=>id!==churchId);
    if(next.length!==churches.length)await kv.set(key,{suggestions,churches:next});
  }
  const gRaw=(await kv.get(IN_REVIEW_GLOBAL_KEY))||{suggestions:[],churches:[]};
  const gSugs=Array.isArray(gRaw.suggestions)?gRaw.suggestions:[];
  const gChs=Array.isArray(gRaw.churches)?gRaw.churches:[];
  if(type==="suggestion"&&field!==undefined){
    const next=gSugs.filter((s:any)=>!(s.churchId===churchId&&s.field===field&&s.modKeyHash===mh));
    if(next.length!==gSugs.length)await kv.set(IN_REVIEW_GLOBAL_KEY,{suggestions:next,churches:gChs});
  }else if(type==="church"){
    const next=gChs.filter((c:any)=>!(c.churchId===churchId&&c.modKeyHash===mh));
    if(next.length!==gChs.length)await kv.set(IN_REVIEW_GLOBAL_KEY,{suggestions:gSugs,churches:next});
  }
}

// On-demand only: a reviewer chooses when to spend an AI check. Never applies an edit.
app.post(`${P}/moderate/evidence`,async(c)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    if(env("AI_REVIEW_ENABLED")!=="1"||!reviewAiAvailable())return c.json({error:"AI evidence checks are not enabled."},503);
    const{churchId,field,proposedValue}=await c.req.json();
    if(typeof churchId!=="string"||!["phone","serviceTimes"].includes(field)||typeof proposedValue!=="string")return c.json({error:"Choose a pending phone or service-times edit."},400);
    const ex=await kv.get(`suggestions:${churchId}`);
    const pending=reviewConsensus(ex?.submissions??[]).find(([f,d])=>f===field&&d?.value===proposedValue);
    if(!pending)return c.json({error:"This proposal changed or is no longer pending. Refresh the queue."},409);
    const st=regionFromChurchId(churchId);
    if(!st)return c.json({error:"Church not found"},404);
    const churches=await getChurches(st);const church=Array.isArray(churches)?churches.find((ch:any)=>ch.id===churchId):null;
    if(!church)return c.json({error:"Church not found"},404);
    if(!church.website)return c.json({error:"This church needs a verified website before evidence can be checked."},422);
    const input=JSON.stringify([churchId,field,proposedValue,church.name,church.address,church.city,church.website]);
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(input)))).map(b=>b.toString(16).padStart(2,"0")).join("");
    const cacheKey=`review-evidence:${hash}`;const cached=await kv.get(cacheKey);
    if(cached&&Date.now()-Date.parse(cached.checkedAt)<86400000)return c.json({evidence:cached});
    if(!(await ipRateLimit("review-ai",modKeyHash(getModKey(c)),10,3600000))||!(await ipRateLimit("review-ai-global","all",100,86400000)))return c.json({error:"Evidence check limit reached. Review manually or try again later."},429);
    const evidence=await checkChurchEvidence(church,field,proposedValue);
    await kv.set(cacheKey,evidence);
    return c.json({evidence});
  }catch(e){console.error("AI evidence check failed",e instanceof Error?e.message:"unknown");return c.json({error:"Evidence could not be checked. Review the church website manually."},502);}
});

// ── Review actions ──
// Callable by a moderator request, the church owner, or the automated engine. Each takes an actor, so
// the audit log says who decided, and a reviewVersion, so a stale decision can't overwrite a newer edit.
export type ReviewActor={type:"moderator";key:string}|{type:"system";id:string}|{type:"church";id:string};
type ReviewResult=
  |{ok:true;churchId:string;field:string;applied:boolean;value?:any;rejected?:boolean;hidden?:boolean;newChurchId?:string;newChurchShortId?:string;before?:string;after?:string}
  |{ok:false;status:number;error:string};
function auditOptsFor(actor:ReviewActor):AuditActorOpts{
  return actor.type==="moderator"?{hashModKey:actor.key}:{actor:{type:actor.type,id:actor.id}};
}
async function releaseInReview(actor:ReviewActor,type:"suggestion"|"church",churchId:string,field?:string){
  if(actor.type==="moderator"&&actor.key)await removeFromInReviewKV(actor.key,type,churchId,field);
}
/** Drops proposals on these fields, e.g. after a direct church edit, so an old vote can't override it in the overlay. */
async function clearFieldProposals(churchId:string,fields:string[]):Promise<void>{
  const k=`suggestions:${churchId}`;const ex=await kv.get(k);
  if(!ex||!Array.isArray(ex.submissions))return;
  const next=ex.submissions.filter((s:any)=>!fields.includes(s.field));
  if(next.length!==ex.submissions.length){ex.submissions=next;await kv.set(k,ex);}
}
const newCommunityId=(st:string,cc:string)=>cc==="US"
  ?`community-${st}-${Date.now()}-${Math.random().toString(36).slice(2,8)}`
  :`community-${cc}-${st}-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
function uniqueShortId(rows:any[],st:string):string{
  const existing=new Set(rows.map((c:any)=>c.shortId||toShortId(c.id,c.state||st)));
  let shortId:string;do{shortId=Math.floor(10000000+Math.random()*90000000).toString();}while(existing.has(shortId));
  return shortId;
}
async function updateRegionCount(st:string,count:number){
  const meta=await getMeta(false);
  if(meta){meta.stateCounts=meta.stateCounts||{};setCount(meta.stateCounts,st,count);meta.lastUpdated=new Date().toISOString();await kv.set("churches:meta",meta);invalidateMetaCache();}
}

/** Moves a listing to a new address as a new listing; the old one waits for re-verification. */
async function relocateListing(o:{churchId:string;st:string;addr:any;rows:any[];actor:ReviewActor;source:string}):Promise<{newId:string;shortId:string}|null>{
  const{churchId,st,addr,rows}=o;
  const source=rows.find((x:any)=>x.id===churchId);
  if(!source)return null;
  const cc=regionCountry(st);
  const newId=newCommunityId(st,cc);
  const shortId=uniqueShortId(rows,st);
  const newChurch:Record<string,unknown>={
    id:newId,shortId,name:source.name,address:addr.address,city:addr.city,state:st,country:cc,lat:addr.lat,lng:addr.lng,
    denomination:source.denomination||"Unknown",attendance:source.attendance||50,website:source.website||"",
    serviceTimes:source.serviceTimes,languages:source.languages,ministries:source.ministries,pastorName:source.pastorName,
    phone:source.phone,email:source.email,lastVerified:Date.now(),relocatedFrom:churchId,
  };
  const oldAddress=[source.address,source.city,source.state].filter(Boolean).join(", ");
  source.listingStatus="pending_reverify";
  source.relocatedTo=newId;
  for(const f of TRANSFERRED_ON_RELOCATE){delete (source as any)[f];}
  rows.push(newChurch);
  await setChurches(st,rows);
  await writeIdx(st,rows);
  await transferClaim(churchId,newId);
  await updateRegionCount(st,rows.length);
  await invalidateReviewStatsCache();
  await queueChurch(newChurch);
  const opts=auditOptsFor(o.actor);
  void recordChurchAudit({church_id:churchId,church_name:source.name,church_city_state:[source.city,st].filter(Boolean).join(", "),state:st,action:"church_relocated",field:"reportRelocated",old_value:{address:oldAddress,lat:source.lat,lng:source.lng},new_value:{relocatedTo:newId,address:addr,lat:addr.lat,lng:addr.lng},source:o.source},opts);
  void recordChurchAudit({church_id:newId,church_name:String(newChurch.name),church_city_state:[addr.city,st].filter(Boolean).join(", "),state:st,action:"church_added",new_value:{name:newChurch.name,city:addr.city,state:st,denomination:newChurch.denomination,relocatedFrom:churchId},source:o.source},opts);
  return{newId,shortId};
}

/** Takes a listing off the map but keeps it whole in hidden_churches, so the decision can be undone. */
async function hideListing(o:{churchId:string;reason:string;value?:unknown;rows?:any[];actor:ReviewActor;source:string;decisionId?:number}):Promise<boolean>{
  const st=regionFromChurchId(o.churchId);
  if(!st||!isValidRegion(st))return false;
  const rows=o.rows??await getChurches(st);
  let doc:any=null;
  if(Array.isArray(rows)){
    doc=rows.find((x:any)=>x.id===o.churchId)||null;
    if(doc){
      const filtered=rows.filter((x:any)=>x.id!==o.churchId);
      await setChurches(st,filtered,undefined,rows);
      await writeIdx(st,filtered);
      await updateRegionCount(st,filtered.length);
    }
  }
  const store=await getPending(st);
  if(store&&Array.isArray(store.churches)&&store.churches.length){
    const pendingCh=store.churches.find((x:any)=>x.id===o.churchId);
    if(pendingCh&&!doc)doc=pendingCh;
    const before=store.churches.length;
    store.churches=store.churches.filter((x:any)=>x.id!==o.churchId);
    if(store.churches.length!==before)await setPending(st,store);
  }
  if(!doc)return false;
  await getD1().prepare(`INSERT INTO hidden_churches(church_id,region,doc,reason,decision_id,hidden_at,restored_at) VALUES(?1,?2,?3,?4,?5,?6,NULL)
    ON CONFLICT(church_id) DO UPDATE SET region=excluded.region,doc=excluded.doc,reason=excluded.reason,decision_id=excluded.decision_id,hidden_at=excluded.hidden_at,restored_at=NULL`)
    .bind(o.churchId,st,JSON.stringify(doc),o.reason,o.decisionId??null,Date.now()).run();
  await invalidateReviewStatsCache();
  void recordChurchAudit({church_id:o.churchId,church_name:doc.name||null,church_city_state:[doc.city,doc.state].filter(Boolean).join(", ")||null,state:st,action:"church_removed",field:o.reason,new_value:o.value??null,source:o.source},auditOptsFor(o.actor));
  return true;
}

/** Puts a hidden listing back on the map with its original id. */
async function restoreListing(o:{churchId:string;actor:ReviewActor;source:string}):Promise<ReviewResult>{
  const row:any=await getD1().prepare("SELECT region,doc FROM hidden_churches WHERE church_id=?1 AND restored_at IS NULL").bind(o.churchId).first();
  if(!row)return{ok:false,status:404,error:"No hidden listing to restore"};
  const st=row.region;const doc=JSON.parse(row.doc);
  const rows=(await getChurches(st))||[];
  if(!Array.isArray(rows))return{ok:false,status:404,error:"Church list not found"};
  if(rows.some((x:any)=>x.id===o.churchId))return{ok:false,status:409,error:"This listing is already on the map"};
  if(doc.shortId&&rows.some((x:any)=>(x.shortId||toShortId(x.id,x.state||st))===doc.shortId))doc.shortId=uniqueShortId(rows,st);
  rows.push(doc);
  await setChurches(st,rows);
  await writeIdx(st,rows);
  await updateRegionCount(st,rows.length);
  await getD1().prepare("UPDATE hidden_churches SET restored_at=?2 WHERE church_id=?1").bind(o.churchId,Date.now()).run();
  await invalidateReviewStatsCache();
  void recordChurchAudit({church_id:o.churchId,church_name:doc.name||null,church_city_state:[doc.city,st].filter(Boolean).join(", ")||null,state:st,action:"church_added",new_value:{name:doc.name,city:doc.city,state:st,denomination:doc.denomination,restored:true},source:o.source},auditOptsFor(o.actor));
  return{ok:true,churchId:o.churchId,field:"listing",applied:true};
}

async function reviewSnapshot(churchId:string,field:string,reviewVersion?:string){
  const k=`suggestions:${churchId}`;const ex=await kv.get(k);
  if(!ex||!Array.isArray(ex.submissions))return null;
  const region=regionFromChurchId(churchId);
  const churches=region?await getChurches(region):null;
  const church=Array.isArray(churches)?churches.find((ch:any)=>ch.id===churchId):null;
  if(reviewVersion!==undefined&&reviewVersion!==await proposalVersion(ex,field,currentReviewValue(church,field,region)))throw new EditConflictError();
  return{k,ex,churches:Array.isArray(churches)?churches:null};
}

/** Approves the pending value (or an edited one) for one field. Throws EditConflictError on a stale reviewVersion. */
async function approveSuggestion(o:{churchId:string;field:string;value?:unknown;reviewVersion?:string;actor:ReviewActor;source?:string}):Promise<ReviewResult>{
  const{churchId,field}=o;const source=o.source||"moderate_approve";
  const snap=await reviewSnapshot(churchId,field,o.reviewVersion);
  if(!snap)return{ok:false,status:404,error:"No suggestions found"};
  const{k,ex,churches:reviewedChurches}=snap;
  let valueToApply:any;
  if(o.value!==undefined&&o.value!==null&&String(o.value).trim()!==""){
    valueToApply=String(o.value).trim();
  }else{
    const heldD=(consensus(ex.submissions,{held:"only"})[field] as any);
    const d=(heldD&&heldD.value!==null?heldD:consensus(ex.submissions)[field]) as any;
    if(!d||d.value===null)return{ok:false,status:400,error:"No value to approve"};
    valueToApply=d.value;
  }
  // Address and relocation approvals need coordinates.
  if(field==="address"||field==="reportRelocated"){
    const parsed=parseAddressValue(valueToApply,regionFromChurchId(churchId)||"");
    if(parsed){
      if(parsed.lat==null||parsed.lng==null){
        const geo=await geocodeAddress(parsed.address,parsed.city,parsed.state);
        if(geo){parsed.lat=geo.lat;parsed.lng=geo.lng;}
      }
      valueToApply=JSON.stringify(parsed);
    }
  }
  const finish=async()=>{
    ex.submissions=ex.submissions.filter((s:any)=>s.field!==field);
    await kv.set(k,ex);
    await releaseInReview(o.actor,"suggestion",churchId,field);
  };
  if(field==="reportRelocated"){
    const st=regionFromChurchId(churchId);
    if(!st||!isValidRegion(st))return{ok:false,status:400,error:"Invalid church ID"};
    const addrObj=parseAddressValue(valueToApply,st);
    if(!addrObj)return{ok:false,status:400,error:"Invalid address format"};
    if(!addrObj.address||!addrObj.city||!addrObj.state)return{ok:false,status:400,error:"Street, city, and state are required"};
    if(addrObj.state!==st)return{ok:false,status:400,error:"New address must be in the same state/region as this church"};
    if(addrObj.lat==null||addrObj.lng==null){
      const geo=await geocodeAddress(addrObj.address,addrObj.city,addrObj.state);
      if(!geo)return{ok:false,status:400,error:"Could not geocode new address"};
      addrObj.lat=geo.lat;addrObj.lng=geo.lng;
    }
    const rows=reviewedChurches??await getChurches(st);
    if(!Array.isArray(rows))return{ok:false,status:404,error:"Church list not found"};
    const moved=await relocateListing({churchId,st,addr:addrObj,rows,actor:o.actor,source});
    if(!moved)return{ok:false,status:404,error:"Church not found"};
    await finish();
    return{ok:true,applied:true,churchId,field,value:valueToApply,newChurchId:moved.newId,newChurchShortId:moved.shortId};
  }
  if(REMOVAL_REPORT_FIELDS.has(field)){
    const st=regionFromChurchId(churchId);
    if(!st||!isValidRegion(st))return{ok:false,status:400,error:"Invalid church ID"};
    const hidden=await hideListing({churchId,reason:field,value:valueToApply,rows:reviewedChurches??undefined,actor:o.actor,source});
    await finish();
    return{ok:true,applied:hidden,hidden,churchId,field,value:valueToApply};
  }
  const singleCon:Record<string,any>={[field]:{approved:true,value:valueToApply,votes:0,needed:THR}};
  const before=reviewValue(reviewedChurches?.find((ch:any)=>ch.id===churchId),field);
  const applied=await applyApprovedCorrections(churchId,singleCon,{source,actor:o.actor},reviewedChurches??undefined);
  if(applied.previousValues){ex.previousValues=ex.previousValues||{};for(const[f,val]of Object.entries(applied.previousValues))ex.previousValues[f]=val;}
  await finish();
  if(applied.updated&&applied.state&&applied.churches&&applied.corrections){void runDeferredIndexAndStats(applied.state,applied.churches,churchId,applied.corrections).catch(()=>{});}
  return{ok:true,applied:applied.updated,churchId,field,value:valueToApply,before,after:reviewValue(applied.churches?.find((ch:any)=>ch.id===churchId),field)};
}

/** Rejects a field's proposals. With value, only submissions of that value are dropped, so a competing value survives. */
async function rejectSuggestion(o:{churchId:string;field:string;value?:string;reviewVersion?:string;actor:ReviewActor;source?:string}):Promise<ReviewResult>{
  const{churchId,field}=o;
  const snap=await reviewSnapshot(churchId,field,o.reviewVersion);
  if(!snap)return{ok:false,status:404,error:"No suggestions found"};
  const{k,ex}=snap;
  const heldRej=(consensus(ex.submissions,{held:"only"})[field] as any)?.value;
  const rejectedVal=o.value??heldRej??(consensus(ex.submissions)[field] as any)?.value;
  ex.submissions=ex.submissions.filter((s:any)=>!(s.field===field&&(o.value===undefined||s.value===o.value)));
  await kv.set(k,ex);
  const st=regionFromChurchId(churchId);
  if(st&&isValidRegion(st)){void recordChurchAudit({church_id:churchId,state:st,action:"suggestion_rejected",field,new_value:rejectedVal,source:o.source||"moderate_reject"},auditOptsFor(o.actor));}
  await releaseInReview(o.actor,"suggestion",churchId,field);
  return{ok:true,applied:false,rejected:true,churchId,field,value:rejectedVal};
}

const moderatorActor=(c:any):ReviewActor=>({type:"moderator",key:getModKey(c)});
const reviewResponse=(c:any,r:ReviewResult,extra:Record<string,unknown>={})=>{
  if(!r.ok)return c.json({error:r.error},r.status);
  const{ok:_ok,...rest}=r;return c.json({success:true,...rest,...extra});
};

const moderateApproveSuggestionHandler=async(c:any)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const{churchId,field,value,reviewVersion}=await c.req.json();
    if(!churchId||!field)return c.json({error:"Missing churchId or field"},400);
    const r=await approveSuggestion({churchId,field,value,reviewVersion,actor:moderatorActor(c)});
    if(r.ok&&usesD1())await recordPersonDecision(churchId,field,"human_approve",r.value,getModKey(c).startsWith("reviewer:")?getModKey(c):"moderator-key");
    return reviewResponse(c,r);
  }catch(e){return serverError(c,e);}
};
app.post(`${P}/moderate/approve/suggestion`,moderateApproveSuggestionHandler);
app.post("/moderate/approve/suggestion",moderateApproveSuggestionHandler);

const moderateRejectSuggestionHandler=async(c:any)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const{churchId,field,value,reviewVersion}=await c.req.json();
    if(!churchId||!field)return c.json({error:"Missing churchId or field"},400);
    const r=await rejectSuggestion({churchId,field,value:typeof value==="string"?value:undefined,reviewVersion,actor:moderatorActor(c)});
    if(!r.ok)return c.json({error:r.error},r.status);
    if(usesD1())await recordPersonDecision(churchId,field,"human_reject",r.value,getModKey(c).startsWith("reviewer:")?getModKey(c):"moderator-key");
    return c.json({success:true,churchId,field,rejected:true});
  }catch(e){return serverError(c,e);}
};
app.post(`${P}/moderate/reject/suggestion`,moderateRejectSuggestionHandler);
app.post("/moderate/reject/suggestion",moderateRejectSuggestionHandler);

// Hidden listings: closed, duplicate and out-of-scope approvals keep the listing so it can be restored.
const moderateHiddenHandler=async(c:any)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const{results}=await getD1().prepare("SELECT church_id,region,doc,reason,decision_id,hidden_at FROM hidden_churches WHERE restored_at IS NULL ORDER BY hidden_at DESC LIMIT 200").all();
    return c.json({hidden:(results||[]).map((r:any)=>{const d=JSON.parse(r.doc);return{churchId:r.church_id,region:r.region,reason:r.reason,decisionId:r.decision_id,hiddenAt:r.hidden_at,name:d.name,city:d.city,state:d.state};})});
  }catch(e){return serverError(c,e);}
};
app.get(`${P}/moderate/hidden`,moderateHiddenHandler);
app.get("/moderate/hidden",moderateHiddenHandler);
const moderateRestoreHandler=async(c:any)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const{churchId}=await c.req.json();
    if(typeof churchId!=="string"||!churchId)return c.json({error:"Missing churchId"},400);
    return reviewResponse(c,await restoreListing({churchId,actor:moderatorActor(c),source:"moderate_restore"}),{restored:true});
  }catch(e){return serverError(c,e);}
};
app.post(`${P}/moderate/restore`,moderateRestoreHandler);
app.post("/moderate/restore",moderateRestoreHandler);

const moderateApproveChurchHandler=async(c:any)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const{churchId}=await c.req.json();
    if(!churchId)return c.json({error:"Missing churchId"},400);
    const parts=churchId.split("-");if(parts.length<3||parts[0]!=="community")return c.json({error:"Invalid community church ID"},400);
    const st=regionFromChurchId(churchId);if(!st)return c.json({error:"Invalid community church ID"},400);
    const store=await getPending(st);
    if(!store||!Array.isArray(store.churches))return c.json({error:"Not found"},404);
    const ch=store.churches.find((x:any)=>x.id===churchId);
    if(!ch)return c.json({error:"Church not found"},404);
    ch.approved=true;await setPending(st,store);
    const mainChurches=(await getChurches(st))||[];
    if(Array.isArray(mainChurches)){
      const exists=mainChurches.some((mc:any)=>mc.id===churchId);
      if(!exists){
        mainChurches.push({id:ch.id,shortId:ch.shortId,name:ch.name,address:ch.address,city:ch.city,state:st,lat:ch.lat,lng:ch.lng,denomination:ch.denomination,attendance:ch.attendance,website:ch.website,serviceTimes:ch.serviceTimes,languages:ch.languages,ministries:ch.ministries,pastorName:ch.pastorName,phone:ch.phone,email:ch.email,lastVerified:Date.now()});
        await setChurches(st,mainChurches);await writeIdx(st,mainChurches);
        void recordChurchAudit({church_id:churchId,church_name:ch.name,church_city_state:[ch.city,ch.state].filter(Boolean).join(", "),state:st,action:"church_approved",new_value:{name:ch.name,city:ch.city,state:st},source:"moderate_approve"},{hashModKey:getModKey(c)});
      }
    }
    const modKey=getModKey(c);if(modKey)await removeFromInReviewKV(modKey,"church",churchId);
    return c.json({success:true,churchId,approved:true});
  }catch(e){return serverError(c,e);}
};
app.post(`${P}/moderate/approve/church`,moderateApproveChurchHandler);
app.post("/moderate/approve/church",moderateApproveChurchHandler);

const moderateRejectChurchHandler=async(c:any)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const{churchId}=await c.req.json();
    if(!churchId)return c.json({error:"Missing churchId"},400);
    const parts=churchId.split("-");if(parts.length<3||parts[0]!=="community")return c.json({error:"Invalid community church ID"},400);
    const st=regionFromChurchId(churchId);if(!st)return c.json({error:"Invalid community church ID"},400);
    const store=await getPending(st);
    if(!store||!Array.isArray(store.churches))return c.json({error:"Not found"},404);
    store.churches=store.churches.filter((x:any)=>x.id!==churchId);
    await setPending(st,store);
    void recordChurchAudit({church_id:churchId,state:st,action:"church_rejected",source:"moderate_reject"},{hashModKey:getModKey(c)});
    const modKey=getModKey(c);if(modKey)await removeFromInReviewKV(modKey,"church",churchId);
    return c.json({success:true,churchId,rejected:true});
  }catch(e){return serverError(c,e);}
};
app.post(`${P}/moderate/reject/church`,moderateRejectChurchHandler);

// ── A reviewer's own changes ──
// Beyond deciding on what visitors propose: look a church up, fix it, add it, take it off the map.
const REVIEWER_FIELDS=[...OWNER_FIELDS,"email","homeCampusId","attendance"];
const CLEARABLE_FIELDS=new Set(["serviceTimes","phone","website","pastorName","languages","ministries","email","homeCampusId"]);
/** A field as an edit form holds it, in the shape edits are sent back in. */
function reviewValue(ch:any,field:string):string|undefined{
  if(!ch)return undefined;
  if(field==="address")return JSON.stringify({address:ch.address||"",city:ch.city||"",state:ch.state||regionFromChurchId(ch.id)||"",postcode:ch.postcode||"",lat:ch.lat,lng:ch.lng});
  const v=ch[field];
  return Array.isArray(v)?v.join(", "):String(v??"");
}
/** Same value, for spotting an edit made since the form opened. Where the pin sits isn't part of it. */
function sameReviewValue(field:string,a:string,b:string):boolean{
  if(field!=="address")return a.trim()===b.trim();
  const key=(v:string)=>{try{const o=JSON.parse(v);return[o.address,o.city,o.state,o.postcode].map((x)=>String(x??"").trim()).join("|");}catch{return v;}};
  return key(a)===key(b);
}
const findListing=async(churchId:unknown):Promise<{st:string;church:any}|null>=>{
  const st=typeof churchId==="string"?regionFromChurchId(churchId):null;
  const rows=st?await getChurches(st):null;
  const church=Array.isArray(rows)?rows.find((x:any)=>x.id===churchId):null;
  return st&&church?{st,church}:null;
};
function reviewerListing(st:string,ch:any){
  return{
    id:ch.id,shortId:ch.shortId||toShortId(ch.id,ch.state||st),country:regionCountry(st),state:ch.state||st,lat:ch.lat,lng:ch.lng,
    fields:Object.fromEntries(REVIEWER_FIELDS.map((f)=>[f,reviewValue(ch,f)??""])),
    lastVerified:ch.lastVerified,listingStatus:ch.listingStatus,relocatedTo:ch.relocatedTo,
  };
}
const reviewerRoute=(path:string,method:"get"|"post",handler:(c:any)=>Promise<Response>)=>{
  const wrapped=async(c:any)=>{try{if(!checkModKey(c))return c.json({error:"Unauthorized"},401);return await handler(c);}catch(e){return serverError(c,e);}};
  app[method](`${P}${path}`,wrapped);app[method](path,wrapped);
};
reviewerRoute("/moderate/church/:churchId","get",async c=>{
  const churchId=c.req.param("churchId");
  const found=await findListing(churchId);
  if(found)return c.json({church:{...reviewerListing(found.st,found.church),claimed:(await claimState(found.church)).claimed}});
  const row:any=usesD1()?await getD1().prepare("SELECT region,doc,reason FROM hidden_churches WHERE church_id=?1 AND restored_at IS NULL").bind(churchId).first():null;
  return row?c.json({church:{...reviewerListing(row.region,JSON.parse(row.doc)),hidden:row.reason}}):c.json({error:"That church isn't on the map"},404);
});
// `was` is what the reviewer saw. A field that changed since is refused, and then nothing is written.
reviewerRoute("/moderate/church/edit","post",async c=>{
  const{churchId,fields,was}=await c.req.json();
  if(!fields||typeof fields!=="object"||Array.isArray(fields)||!Object.keys(fields).length)return c.json({error:"Nothing to change"},400);
  if(Object.values(fields).some((v)=>typeof v!=="string"))return c.json({error:"Field values must be text"},400);
  const found=await findListing(churchId);
  if(!found)return c.json({error:"That church isn't on the map"},404);
  const before=Object.fromEntries(Object.keys(fields).map((f)=>[f,reviewValue(found.church,f)??""]));
  for(const f of Object.keys(fields))if(typeof was?.[f]==="string"&&!sameReviewValue(f,was[f],before[f]))throw new EditConflictError();
  const r=await applyListingEdits(churchId,fields,{allowed:REVIEWER_FIELDS,source:"reviewer_edit",actor:moderatorActor(c),reviewer:true});
  if(!r.applied.length)return c.json({error:r.errors[0]?.error||"Nothing was changed",errors:r.errors},400);
  await invalidateReviewStatsCache();
  return c.json({success:true,applied:r.applied,errors:r.errors,note:r.note,
    before:Object.fromEntries(r.applied.map((f)=>[f,before[f]])),after:Object.fromEntries(r.applied.map((f)=>[f,reviewValue(r.church,f)??""])),
    church:reviewerListing(found.st,r.church)});
});
reviewerRoute("/moderate/church/add","post",async c=>{
  const b=await c.req.json();const text=(v:unknown)=>typeof v==="string"?v.trim():"";
  const st=text(b?.state).toUpperCase();
  if(!isValidRegion(st))return c.json({error:"Use a state or region code, like TX",field:"state"},400);
  for(const[f,label]of[["name","a name"],["address","a street address"],["city","a city"]])if(!text(b[f]))return c.json({error:`Add ${label}`,field:f},400);
  let lat=Number(b.lat),lng=Number(b.lng);
  if(b.lat==null||b.lng==null||!coordsInRegion(lat,lng,st)){
    if(b.lat!=null)return c.json({error:"That pin isn't in this state",field:"pin"},400);
    const geo=await geocodeAddress(text(b.address),text(b.city),st);
    if(!geo)return c.json({error:"The map couldn't find that address. Check it, or give the pin's latitude and longitude.",field:"address"},400);
    lat=geo.lat;lng=geo.lng;
  }
  const list=(v:unknown)=>text(v)?text(v).split(",").map((s)=>s.trim()).filter(Boolean):undefined;
  const email=text(b.email);
  if(email&&!EMAIL_RE.test(email))return c.json({error:"Invalid email address",field:"email"},400);
  // The email is set below as the reviewer's own decision, not queued for one.
  const r=await addChurchCore({...b,email:undefined,languages:list(b.languages),ministries:list(b.ministries),state:st,lat,lng},{actorKey:getModKey(c),auditSource:"reviewer_add",reviewer:true});
  if(r.kind==="error")return c.json({error:r.error},r.status as any);
  if(r.kind==="similar")return c.json({similar:r.similar});
  if(r.kind==="mainDup")return c.json({similar:[r.existingChurch]});
  if(r.kind==="pendingDup")return c.json({error:"A church with this name is already waiting there"},409);
  const churchId=r.mainChurch.id;
  if(email)await applyListingEdits(churchId,{email},{allowed:REVIEWER_FIELDS,source:"reviewer_add",actor:moderatorActor(c),reviewer:true});
  const now=await findListing(churchId);
  return c.json({success:true,church:reviewerListing(st,now?.church??r.mainChurch)});
});
reviewerRoute("/moderate/church/hide","post",async c=>{
  const{churchId,reason}=await c.req.json();
  if(typeof churchId!=="string"||!(REMOVAL_REPORT_FIELDS.has(reason)||reason==="addedByMistake"))return c.json({error:"Choose a reason"},400);
  if(!usesD1())return c.json({error:"Taking a church off the map needs D1."},503);
  const found=await findListing(churchId);
  if(!found)return c.json({error:"That church isn't on the map"},404);
  await hideListing({churchId,reason,actor:moderatorActor(c),source:"reviewer_hide"});
  return c.json({success:true,church:reviewerListing(found.st,found.church)});
});

// ── Automated moderation ──
/** Queues a proposal for the engine and, on the Worker, starts on it right after the response. */
async function queueForModeration(churchId:string,field:string,posthoc=false){
  if(!usesD1()||env("AUTO_MODERATION")==="off")return;
  try{await enqueueModeration(churchId,field,{posthoc});waitUntil(runModerationItem(`${churchId}|${field}`).then(()=>{}).catch(e=>console.error("moderation run failed",e instanceof Error?e.message:"unknown")));}
  catch(e){console.error("moderation enqueue failed",e instanceof Error?e.message:"unknown");}
}
registerModeration({
  findChurch:async(id)=>{const st=regionFromChurchId(id);if(!st||!isValidRegion(st))return null;const rows=await getChurches(st);if(!Array.isArray(rows))return null;const church=rows.find((c:any)=>c.id===id);return church?{church,rows,st}:null;},
  approve:(o)=>approveSuggestion(o),
  reject:(o)=>rejectSuggestion(o),
  restore:(churchId,actor)=>restoreListing({churchId,actor,source:"auto_moderation_undo"}),
  setField:async(churchId,field,value,actor)=>{const applied=await applyApprovedCorrections(churchId,{[field]:{approved:true,value,votes:0,needed:THR}},{source:"auto_moderation",actor});if(applied.updated&&applied.state&&applied.churches&&applied.corrections)void runDeferredIndexAndStats(applied.state,applied.churches,churchId,applied.corrections).catch(()=>{});return applied.updated;},
  isSensitive:(f)=>SENSITIVE_FIELDS.includes(f),
  normalizePhone:(v,st)=>normalizePhone(v,regionCountry(st)),
  parseAddress:(v,st)=>parseAddressValue(v,st),
  geocode:(a)=>a?geocodeAddress(a.address,a.city,a.state):Promise.resolve(null),
  inferDenomination:(name)=>matchD(name),
  inHumanReview:async(churchId,field)=>{const g=await kv.get(IN_REVIEW_GLOBAL_KEY);return Array.isArray(g?.suggestions)&&g.suggestions.some((s:any)=>s.churchId===churchId&&s.field===field);},
});
const moderationRoute=(path:string,method:"get"|"post",handler:(c:any)=>Promise<Response>)=>{
  const wrapped=async(c:any)=>{try{if(!checkModKey(c))return c.json({error:"Unauthorized"},401);if(!usesD1())return c.json({error:"Moderation needs D1."},503);return await handler(c);}catch(e){return serverError(c,e);}};
  app[method](`${P}${path}`,wrapped);app[method](path,wrapped);
};
moderationRoute("/moderate/decisions","get",async c=>{const limit=Number(c.req.query("limit"))||100;return c.json({decisions:await recentDecisions(limit,c.req.query("stage")||undefined)});});
moderationRoute("/moderate/decisions/:id/undo","post",async c=>{const r=await undoDecision(Number(c.req.param("id")),getModKey(c).startsWith("reviewer:")?getModKey(c):"moderator-key");return r.ok?c.json({success:true}):c.json({error:r.error},r.status);});
moderationRoute("/moderate/config","get",async c=>c.json({config:await getModerationConfig(),fields:MODERATION_FIELDS,agreement:await shadowAgreement()}));
moderationRoute("/moderate/config","post",async c=>{const b=await c.req.json().catch(()=>({}));return c.json({config:await setModerationConfig({mode:b.mode,enforceFields:b.enforceFields,reason:typeof b.reason==="string"?b.reason.slice(0,200):undefined})});});
// Queues every proposal already waiting, so the engine evaluates the existing backlog.
moderationRoute("/moderate/engine/backfill","post",async c=>{
  let n=0;
  for(const entry of await kv.getByPrefix("suggestions:")){
    if(!entry?.churchId||!Array.isArray(entry.submissions))continue;
    const fields=new Set<string>(entry.submissions.filter((s:any)=>s.needsModeration===true||SENSITIVE_FIELDS.includes(s.field)).map((s:any)=>s.field));
    for(const f of fields){await enqueueModeration(entry.churchId,f);n++;}
  }
  return c.json({queued:n});
});

// Re-geocode churches that had address corrections applied via the suggestions system.
// Scans all suggestion KV entries for those with previousValues.address (meaning an address
// correction was applied). Geocodes each and updates lat/lng when significantly different.
// Moderator-only. Rate-limited to 1 Nominatim request/sec.
const moderateRegeocode=async(c:any)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    // Find all suggestion entries with applied address corrections
    const allSuggestions=await kv.getByPrefix("suggestions:");
    if(!Array.isArray(allSuggestions)||!allSuggestions.length)return c.json({success:true,message:"No suggestions found",updated:0});
    const churchIds:string[]=[];
    for(const entry of allSuggestions){
      if(!entry?.churchId)continue;
      if(entry.previousValues?.address!=null)churchIds.push(entry.churchId);
    }
    if(!churchIds.length)return c.json({success:true,message:"No address corrections found in suggestions",suggestionsScanned:allSuggestions.length,updated:0});
    // Group by state
    const byState=new Map<string,string[]>();
    for(const id of churchIds){
      const st=stateFromChurchId(id);
      if(!st)continue;
      if(!byState.has(st))byState.set(st,[]);
      byState.get(st)!.push(id);
    }
    let updated=0,failed=0,skipped=0,geocodeCalls=0;const details:any[]=[];
    for(const[st,ids]of byState){
      const churches=await getChurches(st);
      if(!Array.isArray(churches))continue;
      const byId=new Map<string,any>();for(const ch of churches)if(ch.id)byId.set(ch.id,ch);
      let stateChanged=false;
      for(const id of ids){
        const ch=byId.get(id);if(!ch)continue;
        const addr=(ch.address??"").trim(),city=(ch.city??"").trim(),state=(ch.state??"").trim();
        if(!addr||!city){skipped++;continue;}
        if(geocodeCalls>0)await new Promise(r=>setTimeout(r,1100));
        geocodeCalls++;
        const geo=await geocodeAddress(addr,city,state);
        if(geo){
          const latDiff=Math.abs((ch.lat||0)-geo.lat),lngDiff=Math.abs((ch.lng||0)-geo.lng);
          if(latDiff>0.008||lngDiff>0.008){
            const oldLat=ch.lat,oldLng=ch.lng;
            ch.lat=geo.lat;ch.lng=geo.lng;updated++;stateChanged=true;
            details.push({id,name:ch.name,state:st,oldLat,oldLng,newLat:geo.lat,newLng:geo.lng});
          }else{skipped++;}
        }else{failed++;}
      }
      if(stateChanged){await setChurches(st,churches);await writeIdx(st,churches);}
    }
    return c.json({success:true,suggestionsScanned:allSuggestions.length,addressCorrections:churchIds.length,statesChecked:[...byState.keys()],updated,failed,skipped,geocodeCalls,details});
  }catch(e){return serverError(c,e);}
};
app.post(`${P}/moderate/regeocode`,moderateRegeocode);

const moderateInReviewAddHandler=async(c:any)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const modKey=getModKey(c);if(!modKey)return c.json({error:"Unauthorized"},401);
    const body=await c.req.json().catch(()=>({}));
    const{type,churchId,field}=body;
    if(!type||!churchId)return c.json({error:"Missing type or churchId"},400);
    if(type!=="suggestion"&&type!=="church")return c.json({error:"Invalid type"},400);
    if(type==="suggestion"&&field===undefined)return c.json({error:"Missing field for suggestion"},400);
    const key=inReviewKVKey(modKey);
    const raw=(await kv.get(key))||{suggestions:[],churches:[]};
    const suggestions=Array.isArray(raw.suggestions)?[...raw.suggestions]:[];
    const churches=Array.isArray(raw.churches)?[...raw.churches]:[];
    const mh=modKeyHash(modKey);
    if(type==="suggestion"){
      const exists=suggestions.some((s:any)=>s.churchId===churchId&&s.field===field);
      if(!exists)suggestions.push({churchId,field});
    }else{
      if(!churches.includes(churchId))churches.push(churchId);
    }
    await kv.set(key,{suggestions,churches});
    const gRaw=(await kv.get(IN_REVIEW_GLOBAL_KEY))||{suggestions:[],churches:[]};
    const gSugs=Array.isArray(gRaw.suggestions)?[...gRaw.suggestions]:[];
    const gChs=Array.isArray(gRaw.churches)?[...gRaw.churches]:[];
    if(type==="suggestion"){
      if(!gSugs.some((s:any)=>s.churchId===churchId&&s.field===field))gSugs.push({churchId,field,modKeyHash:mh});
    }else{
      if(!gChs.some((c:any)=>c.churchId===churchId))gChs.push({churchId,modKeyHash:mh});
    }
    await kv.set(IN_REVIEW_GLOBAL_KEY,{suggestions:gSugs,churches:gChs});
    return c.json({success:true});
  }catch(e){return serverError(c,e);}
};

const moderateInReviewRemoveHandler=async(c:any)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const modKey=getModKey(c);if(!modKey)return c.json({error:"Unauthorized"},401);
    const body=await c.req.json().catch(()=>({}));
    const{type,churchId,field}=body;
    if(!type||!churchId)return c.json({error:"Missing type or churchId"},400);
    if(type==="suggestion"&&field===undefined)return c.json({error:"Missing field for suggestion"},400);
    await removeFromInReviewKV(modKey,type,churchId,field);
    return c.json({success:true});
  }catch(e){return serverError(c,e);}
};

app.post(`${P}/moderate/in-review/add`,moderateInReviewAddHandler);
app.post("/moderate/in-review/add",moderateInReviewAddHandler);
app.post(`${P}/moderate/in-review/remove`,moderateInReviewRemoveHandler);
app.post("/moderate/in-review/remove",moderateInReviewRemoveHandler);
app.post("/moderate/reject/church",moderateRejectChurchHandler);

// ── Audit log (moderator-only) ──
app.get(`${P}/audit/recent`,async(c)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const limit=Math.min(500,Math.max(1,parseInt(c.req.query("limit")||"200")||200));
    const entries=await queryAuditRecent(limit);
    return c.json({entries});
  }catch(e){return serverError(c,e);}
});
app.get(`${P}/audit/state/:state`,async(c)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const st=(c.req.param("state")||"").toUpperCase();if(!st||!isValidRegion(st))return c.json({error:"Invalid state"},400);
    const limit=Math.min(500,Math.max(1,parseInt(c.req.query("limit")||"200")||200));
    const entries=await queryAuditByState(st,limit);
    return c.json({state:st,entries});
  }catch(e){return serverError(c,e);}
});
app.get(`${P}/audit/church/:churchId`,async(c)=>{
  try{
    if(!checkModKey(c))return c.json({error:"Unauthorized"},401);
    const churchId=c.req.param("churchId");if(!churchId)return c.json({error:"Missing churchId"},400);
    const limit=Math.min(500,Math.max(1,parseInt(c.req.query("limit")||"100")||100));
    const entries=await queryAuditByChurch(churchId,limit);
    return c.json({churchId,entries});
  }catch(e){return serverError(c,e);}
});

// ── Church reactions (Netflix-style thumbs) ──
const REACTIONS = ["not_for_me", "like", "love"] as const;
function reactionCounts(reactions: { reaction: string }[]) {
  const counts = { not_for_me: 0, like: 0, love: 0 };
  for (const r of reactions) {
    if (REACTIONS.includes(r.reaction as any)) (counts as any)[r.reaction]++;
  }
  return counts;
}

// Registered before /:churchId, which would otherwise match "bulk".
app.get(`${P}/churches/reactions/bulk`, async (c) => {
  try {
    const st = c.req.query("state")?.toUpperCase();
    if (!st || !isValidRegion(st)) return c.json({ error: "Missing or invalid state" }, 400);
    const churches = await getChurches(st);
    if (!Array.isArray(churches) || churches.length === 0) return c.json({ state: st, counts: {} });
    const keys = churches.map((ch: any) => `reactions:${ch.id}`);
    const BATCH = 200;
    const counts: Record<string, { not_for_me: number; like: number; love: number }> = {};
    for (let i = 0; i < keys.length; i += BATCH) {
      const chunk = keys.slice(i, i + BATCH);
      const values = await kv.mget(chunk);
      for (let j = 0; j < chunk.length; j++) {
        const churchId = chunk[j].replace(/^reactions:/, "");
        const store = values[j];
        const reactions = store?.reactions && Array.isArray(store.reactions) ? store.reactions : [];
        counts[churchId] = reactionCounts(reactions);
      }
    }
    return c.json({ state: st, counts });
  } catch (e) {
    console.error(`${c.req.method} ${c.req.path} failed:`, e);
    return c.json({ state: c.req.query("state") ?? "", counts: {}, error: SERVER_ERROR_MSG }, 500);
  }
});
app.get(`${P}/churches/reactions/:churchId`, async (c) => {
  try {
    const churchId = c.req.param("churchId");
    const ip = cip(c);
    const key = `reactions:${churchId}`;
    const store = (await kv.get(key)) || { reactions: [] };
    const reactions = Array.isArray(store.reactions) ? store.reactions : [];
    const myEntry = reactions.find((x: any) => x.ip === ip);
    const myReaction = myEntry ? myEntry.reaction : null;
    return c.json({ churchId, myReaction, counts: reactionCounts(reactions) });
  } catch (e) {
    console.error(`${c.req.method} ${c.req.path} failed:`, e);
    return c.json({ churchId: c.req.param("churchId"), myReaction: null, counts: { not_for_me: 0, like: 0, love: 0 }, error: SERVER_ERROR_MSG }, 500);
  }
});

app.post(`${P}/churches/react/:churchId`, async (c) => {
  try {
    const churchId = c.req.param("churchId");
    const ip = cip(c);
    const body = await c.req.json().catch(() => ({}));
    const reaction = body.reaction;
    if (!reaction || !REACTIONS.includes(reaction)) {
      return c.json({ error: "Invalid reaction; use not_for_me, like, or love" }, 400);
    }
    const key = `reactions:${churchId}`;
    const store = (await kv.get(key)) || { reactions: [] };
    const reactions = Array.isArray(store.reactions) ? store.reactions : [];
    const existing = reactions.find((x: any) => x.ip === ip);
    const isToggleOff = existing && existing.reaction === reaction;
    const withoutMe = reactions.filter((x: any) => x.ip !== ip);
    if (!isToggleOff) {
      withoutMe.push({ ip, reaction, timestamp: Date.now() });
    }
    store.reactions = withoutMe;
    await kv.set(key, store);
    return c.json({ success: true, myReaction: isToggleOff ? null : reaction, counts: reactionCounts(withoutMe) });
  } catch (e) {
    console.error(`${c.req.method} ${c.req.path} failed:`, e);
    return c.json({ error: SERVER_ERROR_MSG }, 500);
  }
});


// ── Twitter / X automated posting v2 ──
const TWITTER_URL="https://api.twitter.com/2/tweets";
const DAILY_TWEET_CAP=3;
// National milestones used for \"we reached X churches\" tweets.
// Includes early milestones plus higher ones for future growth.
const NATIONAL_MILESTONES=[500,1000,2500,5000,10000,25000,50000,100000,250000,500000];
const STATE_MILESTONES=[100,250,500,1000,2500];
const COMMUNITY_MILESTONES=[100,500,1000,2500,5000];

function percentEncode(s:string):string{return encodeURIComponent(s).replace(/[!'()*]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase());}

async function hmacSha1(key:Uint8Array,data:string):Promise<string>{
  const ck=await crypto.subtle.importKey("raw",key,{name:"HMAC",hash:"SHA-1"},false,["sign"]);
  const sig=await crypto.subtle.sign("HMAC",ck,new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function oauthHeader(method:string,url:string,body:Record<string,string>={}):Promise<string>{
  const apiKey=env("TWITTER_API_KEY")||"";
  const apiSecret=env("TWITTER_API_SECRET")||"";
  const token=env("TWITTER_ACCESS_TOKEN")||"";
  const tokenSecret=env("TWITTER_ACCESS_TOKEN_SECRET")||"";
  if(!apiKey||!apiSecret||!token||!tokenSecret)throw new Error("Twitter credentials not configured");
  const ts=Math.floor(Date.now()/1000).toString();
  const nonce=crypto.randomUUID().replace(/-/g,"");
  const params:Record<string,string>={
    oauth_consumer_key:apiKey,oauth_nonce:nonce,oauth_signature_method:"HMAC-SHA1",
    oauth_timestamp:ts,oauth_token:token,oauth_version:"1.0",...body
  };
  const sorted=Object.keys(params).sort().map(k=>`${percentEncode(k)}=${percentEncode(params[k])}`).join("&");
  const base=`${method.toUpperCase()}&${percentEncode(url)}&${percentEncode(sorted)}`;
  const sigKey=new TextEncoder().encode(`${percentEncode(apiSecret)}&${percentEncode(tokenSecret)}`);
  const sig=await hmacSha1(sigKey,base);
  return `OAuth oauth_consumer_key="${percentEncode(apiKey)}",oauth_nonce="${percentEncode(nonce)}",oauth_signature="${percentEncode(sig)}",oauth_signature_method="HMAC-SHA1",oauth_timestamp="${ts}",oauth_token="${percentEncode(token)}",oauth_version="1.0"`;
}

async function postTweet(text:string):Promise<{success:boolean;tweetId?:string;error?:string}>{
  try{
    const auth=await oauthHeader("POST",TWITTER_URL);
    const res=await fetch(TWITTER_URL,{method:"POST",headers:{"Authorization":auth,"Content-Type":"application/json"},body:JSON.stringify({text})});
    if(!res.ok){const e=await res.text();return{success:false,error:`${res.status}: ${e}`};}
    const data=await res.json();return{success:true,tweetId:data?.data?.id};
  }catch(e){return{success:false,error:`${e}`};}
}

function hashCode(s:string):number{let h=0;for(let i=0;i<s.length;i++){h=((h<<5)-h)+s.charCodeAt(i);h|=0;}return h;}

function pickTemplate<T>(templates:T[],seed:string):T{return templates[Math.abs(hashCode(seed))%templates.length];}

// Queue a church for future tweeting (1/day max)
async function queueChurch(ch:any):Promise<void>{
  try{
    if(!env("TWITTER_API_KEY"))return;
    const queue:any[]=(await kv.get("twitter:church-queue"))||[];
    // Dedup by church id
    if(queue.some((q:any)=>q.id===ch.id))return;
    queue.push({id:ch.id,shortId:ch.shortId,name:ch.name,city:ch.city,state:ch.state,denomination:ch.denomination,queuedAt:Date.now()});
    // Keep queue manageable
    if(queue.length>100)queue.splice(0,queue.length-100);
    await kv.set("twitter:church-queue",queue);
  }catch(_){}
}

// Queue a deploy message for next scheduled slot
async function queueDeploy(msg:string):Promise<void>{
  try{
    if(!env("TWITTER_API_KEY"))return;
    const queue:any[]=(await kv.get("twitter:deploy-queue"))||[];
    queue.push({message:msg,queuedAt:Date.now()});
    if(queue.length>20)queue.splice(0,queue.length-20);
    await kv.set("twitter:deploy-queue",queue);
  }catch(_){}
}

// ── Tweet text builders ──

function churchTweet(ch:any):string{
  const templates=[
    (n:string,c:string,s:string,u:string)=>`Here's ${n} in ${c}, ${s} — just added to the map! ${u}`,
    (n:string,c:string,s:string,u:string)=>`Here's a new one: ${n} in ${c}, ${s} is now on the map. ${u}`,
    (n:string,c:string,s:string,u:string)=>`Here's another church mapped: ${n} in ${c}, ${s}. ${u}`,
    (n:string,c:string,s:string,u:string)=>`Here's ${n} — ${c}, ${s} now represented on the map! ${u}`,
    (n:string,c:string,s:string,u:string)=>`Here's your newest addition: ${n} in ${c}, ${s}. ${u}`,
  ];
  const st=(ch.state||"").toUpperCase();
  const sid=(ch.shortId&&/^\d{8}$/.test(ch.shortId))?ch.shortId:toShortId(ch.id||"",ch.state||"",ch.shortId);
  const url=`heresmychurch.com/US/${st.toLowerCase()}/${sid}`;
  const name=(ch.name||"A church").slice(0,80);
  const city=(ch.city||"").slice(0,40)||"a city";
  return pickTemplate(templates,ch.id||name)(name,city,st,url).slice(0,280);
}

const MAX_DEPLOY_TWEET_LEN = 89;
const DEPLOY_TWEET_FALLBACK = "We shipped a small update to the map.";

/** Words that mean the commit is internal/dev-only — don't tweet that. */
const DEV_JARGON = /\b(refactor|api\s+endpoint|endpoints|maintainability|readability|cors|typescript|eslint|dependencies|middleware|webhook|auth\s+token|env\s+var)\b/i;

/** Turn commit message into one specific, layman tweet about the actual improvement. Not random. */
function deployTweet(msg?: string): string {
  const raw = (msg || "").replace(/\n/g, " ").trim();
  if (!raw) return DEPLOY_TWEET_FALLBACK.slice(0, MAX_DEPLOY_TWEET_LEN);

  // Explicit tweet text: use "tweet: Your exact phrase" in the commit message
  const tweetMatch = raw.match(/\btweet:\s*(.+)/i);
  if (tweetMatch) {
    const exact = tweetMatch[1].replace(/\n/g, " ").trim();
    if (exact.length >= 15) return exact.slice(0, MAX_DEPLOY_TWEET_LEN);
  }

  // Humanize conventional commit into one sentence (feat/fix → We added / We fixed)
  const noPrefix = raw.replace(/^(feat|fix|chore|refactor|docs|style)(\([^)]*\))?:\s*/i, "").trim();
  const rest = noPrefix.slice(0, 80);
  if (!rest) return DEPLOY_TWEET_FALLBACK.slice(0, MAX_DEPLOY_TWEET_LEN);

  const lead = rest.charAt(0).toLowerCase() + rest.slice(1);
  let out: string;
  if (/^feat/i.test(raw)) out = "We added " + lead;
  else if (/^fix/i.test(raw)) out = "We fixed " + lead;
  else if (/^chore|^docs|^style|^refactor/i.test(raw)) out = "We updated " + lead;
  else out = "We updated " + lead;

  out = out.replace(/^(We added) add /i, "$1 ").replace(/^(We fixed) fix(ed)? /i, "$1 ").replace(/^(We updated) update(d)? /i, "$1 ");
  if (!out.endsWith(".") && !out.endsWith("!")) out += ".";

  // If it still sounds like internal dev notes, use the generic line instead
  if (DEV_JARGON.test(out)) return DEPLOY_TWEET_FALLBACK.slice(0, MAX_DEPLOY_TWEET_LEN);
  return out.slice(0, MAX_DEPLOY_TWEET_LEN);
}

function nationalMilestoneTweet(total:number,milestone:number):string{
  const templates=[
    (t:number)=>`Here's a milestone: ${t.toLocaleString()} churches mapped across America! Every church added helps someone find their community.`,
    (t:number)=>`Here's something to celebrate: ${t.toLocaleString()} churches now on the map across the U.S.!`,
    (t:number)=>`Here's how far we've come: ${t.toLocaleString()} churches mapped so far. Thanks to everyone adding their church!`,
  ];
  // Seed by the milestone we just crossed so copy is stable for that threshold.
  return pickTemplate(templates,`national-${milestone}`)(total).slice(0,280);
}

function stateMilestoneTweet(st:string,stateName:string,count:number):string{
  const templates=[
    (sn:string,c:number)=>`Here's a milestone for ${sn}: ${c.toLocaleString()} churches now on the map!`,
    (sn:string,c:number)=>`Here's some news from ${sn}: we just hit ${c.toLocaleString()} churches mapped!`,
    (sn:string,c:number)=>`Here's ${sn} growing: ${c.toLocaleString()} churches and counting!`,
  ];
  return pickTemplate(templates,`state-${st}-${count}`)(stateName,count).slice(0,280);
}

function accuracyMilestoneTweet(stateName:string,pct:number):string{
  const templates=[
    (sn:string,p:number)=>`Here's progress: ${p}% of churches in ${sn} now have complete info. The community keeps making the data better!`,
    (sn:string,p:number)=>`Here's the community at work: ${sn} churches are ${p}% complete with accurate data!`,
    (sn:string,p:number)=>`Here's a win for data quality: ${p}% of ${sn}'s churches now have full details!`,
  ];
  return pickTemplate(templates,`acc-${stateName}-${pct}`)(stateName,pct).slice(0,280);
}

function communityMilestoneTweet(corrections:number):string{
  const templates=[
    (c:number)=>`Here's the community at work: ${c.toLocaleString()} corrections made to church data so far! Every fix makes the map more useful.`,
    (c:number)=>`Here's a milestone: our community has made ${c.toLocaleString()} data corrections. That's real people making real improvements!`,
  ];
  return pickTemplate(templates,`community-${corrections}`)(corrections).slice(0,280);
}

// ── Fun facts generator ──

async function generateFunFact():Promise<{text:string;category:string}|null>{
  try{
    const meta=await getMeta();
    const sc:Record<string,number>=meta?.stateCounts||{};
    const total=Object.values(sc).reduce((a:number,b:number)=>a+b,0);
    if(total<50)return null;

    const [stats_raw,pop]=await kv.mget(["community:stats","state-populations-v1"]);
    const stats=stats_raw||{totalCorrections:0,churchesImproved:[],totalConfirmations:0};

    // Collect all possible facts
    const facts:{text:string;category:string;id:string}[]=[];
    const stateEntries=Object.entries(sc).filter(([a,c])=>a!=="DC"&&c>10);
    const stateInfo=(abbr:string)=>US.find(s=>s.a===abbr);

    // Category 1: State coverage with population
    if(pop&&stateEntries.length>0){
      const randomStates=stateEntries.sort(()=>Math.random()-0.5).slice(0,5);
      for(const[st,count]of randomStates){
        const si=stateInfo(st);const p=pop[st];
        if(si&&p&&p>0){
          const ratio=Math.round(p/count);
          facts.push({text:`Here's a look at ${si.n}: ${count.toLocaleString()} churches mapped — that's about 1 church for every ${ratio.toLocaleString()} people.`,category:"coverage",id:`cov-${st}`});
        }
      }
    }

    // Category 2: State comparisons (top/bottom)
    if(stateEntries.length>=5){
      const sorted=[...stateEntries].sort((a,b)=>b[1]-a[1]);
      const top3=sorted.slice(0,3).map(([st,c])=>`${stateInfo(st)?.n||st} (${c.toLocaleString()})`).join(", ");
      facts.push({text:`Here's the top 3 states by churches mapped: ${top3}.`,category:"comparison",id:"top3"});
      const bottom3=sorted.slice(-3).reverse().map(([st,c])=>`${stateInfo(st)?.n||st} (${c.toLocaleString()})`).join(", ");
      facts.push({text:`Here's where we need the most help: ${bottom3} have the fewest churches mapped. Know a church there? Add it!`,category:"comparison",id:"bottom3"});
    }

    // Category 3: Denomination breakdown (pick a random populated state)
    if(stateEntries.length>0){
      const[randomSt]=stateEntries[Math.floor(Math.random()*stateEntries.length)];
      const churches=await getChurches(randomSt);
      if(Array.isArray(churches)&&churches.length>20){
        const denomCounts:Record<string,number>={};
        for(const ch of churches){const d=(ch.denomination||"Unknown").trim();denomCounts[d]=(denomCounts[d]||0)+1;}
        const sortedDenoms=Object.entries(denomCounts).filter(([d])=>d!=="Unknown").sort((a,b)=>b[1]-a[1]);
        if(sortedDenoms.length>0){
          const[topDenom,topCount]=sortedDenoms[0];
          const pct=Math.round((topCount/churches.length)*100);
          const si=stateInfo(randomSt);
          facts.push({text:`Here's a fun fact: ${topDenom} churches make up ${pct}% of all churches mapped in ${si?.n||randomSt}.`,category:"denomination",id:`denom-${randomSt}`});
        }
      }
    }

    // Category 4: National denomination stats
    {
      const allDenoms:Record<string,number>={};
      // Sample up to 10 states for performance
      const sample=stateEntries.sort(()=>Math.random()-0.5).slice(0,10);
      const keys=sample.map(([st])=>churchesKey(regionCountry(st),st));
      const vals=await kv.mget(keys);
      for(const churches of vals){
        if(!Array.isArray(churches))continue;
        for(const ch of churches){const d=(ch.denomination||"Unknown").trim();allDenoms[d]=(allDenoms[d]||0)+1;}
      }
      const sortedAll=Object.entries(allDenoms).filter(([d])=>d!=="Unknown").sort((a,b)=>b[1]-a[1]);
      if(sortedAll.length>=3){
        const totalSampled=Object.values(allDenoms).reduce((a,b)=>a+b,0);
        const[topD,topC]=sortedAll[0];
        const topPct=Math.round((topC/totalSampled)*100);
        facts.push({text:`Here's a fun fact: ${topD} is the most common denomination on the map, making up about ${topPct}% of churches.`,category:"denomination",id:`denom-national-${topD}`});
      }
    }

    // Category 5: Community contributions
    if(stats.totalCorrections>0){
      const improved=Array.isArray(stats.churchesImproved)?stats.churchesImproved.length:0;
      facts.push({text:`Here's something cool: The community has made ${stats.totalCorrections.toLocaleString()} corrections to church data, improving ${improved.toLocaleString()} churches so far.`,category:"community",id:`comm-${stats.totalCorrections}`});
    }

    // Category 6: Total churches nationally (exclude DC so we never say "51 states")
    const stateCountForCopy=stateEntries.filter(([a])=>a!=="DC").length;
    facts.push({text:`Here's where we stand: ${total.toLocaleString()} churches mapped across ${stateCountForCopy} states. Every church added helps someone find their community.`,category:"total",id:`total-${total}`});

    // Category 7: Attendance patterns (sample a state)
    if(stateEntries.length>0){
      const[randomSt]=stateEntries[Math.floor(Math.random()*stateEntries.length)];
      const churches=await getChurches(randomSt);
      if(Array.isArray(churches)&&churches.length>20){
        const atts=churches.map((ch:any)=>ch.attendance||0).filter((a:number)=>a>0);
        if(atts.length>10){
          const avg=Math.round(atts.reduce((a:number,b:number)=>a+b,0)/atts.length);
          const si=stateInfo(randomSt);
          facts.push({text:`Here's an interesting find: The average church in ${si?.n||randomSt} on our map has about ${avg.toLocaleString()} people attending.`,category:"attendance",id:`att-${randomSt}`});
        }
      }
    }

    if(!facts.length)return null;

    // Avoid repeating recent fun facts
    const history:string[]=(await kv.get("twitter:funfact-history"))||[];
    const available=facts.filter(f=>!history.includes(f.id));
    const pick=available.length>0?available[Math.floor(Math.random()*available.length)]:facts[Math.floor(Math.random()*facts.length)];

    // Update history
    history.unshift(pick.id);
    await kv.set("twitter:funfact-history",history.slice(0,50));

    return{text:pick.text.slice(0,280),category:pick.category};
  }catch(_){return null;}
}

// ── Milestone detection ──

async function checkMilestones():Promise<{text:string;id:string}|null>{
  try{
    const reached:any=(await kv.get("twitter:milestones"))||{national:[],states:{},accuracy:{},community:[]};
    // Normalize old format (was just an array)
    if(Array.isArray(reached)){
      const old=reached as number[];
      const normalized={national:old,states:{} as Record<string,number[]>,accuracy:{} as Record<string,number[]>,community:[] as number[]};
      await kv.set("twitter:milestones",normalized);
      return checkMilestonesInner(normalized);
    }
    return checkMilestonesInner(reached);
  }catch(_){return null;}
}

async function checkMilestonesInner(reached:{national:number[];states:Record<string,number[]>;accuracy:Record<string,number[]>;community:number[]}):Promise<{text:string;id:string}|null>{
  const meta=await getMeta();
  const sc:Record<string,number>=meta?.stateCounts||{};

  // National milestones — pre-seed already-passed ones, only tweet the newest crossing
  const total=Object.values(sc).reduce((a:number,b:number)=>a+b,0);
  let nationalDirty=false;
  let latestNational:{m:number;next:number}|null=null;
  for(const m of NATIONAL_MILESTONES){
    if(total>=m&&!reached.national.includes(m)){
      reached.national.push(m);nationalDirty=true;
      const next=NATIONAL_MILESTONES.find(x=>x>m)||m*2;
      latestNational={m,next};
    }
  }
  if(nationalDirty)await kv.set("twitter:milestones",reached);
  if(latestNational){
    return{text:nationalMilestoneTweet(total,latestNational.m),id:`national-${latestNational.m}`};
  }

  // State milestones — pre-seed passed ones, only tweet the newest per state
  let stateDirty=false;
  let latestState:{st:string;name:string;count:number;m:number}|null=null;
  for(const[st,count]of Object.entries(sc)){
    const si=US.find(s=>s.a===st);
    if(!si)continue;
    if(!reached.states[st])reached.states[st]=[];
    for(const m of STATE_MILESTONES){
      if(count>=m&&!reached.states[st].includes(m)){
        reached.states[st].push(m);stateDirty=true;
        latestState={st,name:si.n,count,m};
      }
    }
  }
  if(stateDirty)await kv.set("twitter:milestones",reached);
  if(latestState){
    return{text:stateMilestoneTweet(latestState.st,latestState.name,latestState.count),id:`state-${latestState.st}-${latestState.m}`};
  }

  // Accuracy milestones (check a few random states)
  const populated=Object.entries(sc).filter(([_,c])=>c>50);
  const sample=populated.sort(()=>Math.random()-0.5).slice(0,5);
  for(const[st]of sample){
    const churches=await getChurches(st);
    if(!Array.isArray(churches)||churches.length<50)continue;
    let needsReview=0;
    for(const ch of churches){const r=churchNeedsReview(ch);if(r.needsReview)needsReview++;}
    const completePct=Math.round(((churches.length-needsReview)/churches.length)*100);
    const si=US.find(s=>s.a===st);
    if(!si)continue;
    const accThresholds=[80,90,95];
    const stReached=reached.accuracy[st]||[];
    for(const t of accThresholds){
      if(completePct>=t&&!stReached.includes(t)){
        if(!reached.accuracy[st])reached.accuracy[st]=[];
        reached.accuracy[st].push(t);
        await kv.set("twitter:milestones",reached);
        return{text:accuracyMilestoneTweet(si.n,completePct),id:`acc-${st}-${t}`};
      }
    }
  }

  // Community correction milestones — pre-seed passed ones
  const stats=(await kv.get("community:stats"))||{totalCorrections:0};
  let commDirty=false;let latestComm:number|null=null;
  for(const m of COMMUNITY_MILESTONES){
    if(stats.totalCorrections>=m&&!reached.community.includes(m)){
      reached.community.push(m);commDirty=true;latestComm=m;
    }
  }
  if(commDirty)await kv.set("twitter:milestones",reached);
  if(latestComm){
    return{text:communityMilestoneTweet(stats.totalCorrections),id:`community-${latestComm}`};
  }

  return null;
}

// ── Scheduled posting logic ──

async function getDaily():{date:string;count:number;types:{church:number;deploy:number;milestone:number;funfact:number}}{
  const today=new Date().toISOString().slice(0,10);
  const daily=(await kv.get("twitter:daily"))||{date:"",count:0,types:{church:0,deploy:0,milestone:0,funfact:0}};
  if(daily.date!==today)return{date:today,count:0,types:{church:0,deploy:0,milestone:0,funfact:0}};
  if(!daily.types)daily.types={church:0,deploy:0,milestone:0,funfact:0};
  return daily;
}

async function logTweet(eventType:string,entityId:string,text:string,result:{success:boolean;tweetId?:string;error?:string},daily:any):Promise<void>{
  const log:any[]=(await kv.get("twitter:log"))||[];
  log.unshift({eventType,entityId,text,timestamp:Date.now(),success:result.success,tweetId:result.tweetId,error:result.error});
  await kv.set("twitter:log",log.slice(0,100));
  daily.count++;
  const typeKey=eventType==="church_added"?"church":eventType==="deploy"?"deploy":eventType==="milestone"?"milestone":"funfact";
  daily.types[typeKey]=(daily.types[typeKey]||0)+1;
  await kv.set("twitter:daily",daily);
}

async function runScheduledPost():Promise<{posted:boolean;type?:string;text?:string;error?:string}>{
  try{
    if(!env("TWITTER_API_KEY"))return{posted:false,error:"No Twitter credentials"};

    const daily=await getDaily();
    if(daily.count>=DAILY_TWEET_CAP)return{posted:false,error:`Daily cap reached (${DAILY_TWEET_CAP})`};

    // Priority 1: Church from queue (max 1/day)
    if(daily.types.church<1){
      const queue:any[]=(await kv.get("twitter:church-queue"))||[];
      if(queue.length>0){
        const ch=queue.shift()!;
        await kv.set("twitter:church-queue",queue);
        const text=churchTweet(ch);
        const result=await postTweet(text);
        await logTweet("church_added",ch.id,text,result,daily);
        return{posted:true,type:"church_added",text};
      }
    }

    // Priority 2: Milestones (deploy/app-update posts removed)
    if(daily.types.milestone<1){
      const milestone=await checkMilestones();
      if(milestone){
        const result=await postTweet(milestone.text);
        await logTweet("milestone",milestone.id,milestone.text,result,daily);
        return{posted:true,type:"milestone",text:milestone.text};
      }
    }

    // Priority 3: Fun facts (max 2/day)
    if(daily.types.funfact<2){
      const fact=await generateFunFact();
      if(fact){
        const result=await postTweet(fact.text);
        await logTweet("funfact",`fact-${Date.now()}`,fact.text,result,daily);
        return{posted:true,type:"funfact",text:fact.text};
      }
    }

    return{posted:false,error:"Nothing to post"};
  }catch(e){return{posted:false,error:`${e}`};}
}

// Monday morning: weekly community impact recap (overrides that slot)
const ONE_WEEK_MS=7*24*60*60*1000;

async function generateWeeklyRecap():Promise<string|null>{
  try{
    const now=Date.now();
    const cutoff=now-ONE_WEEK_MS;
    const log:any[]=(await kv.get("twitter:log"))||[];
    const churchAddedCount=log.filter((e:any)=>e.eventType==="church_added"&&e.timestamp>cutoff).length;
    const stats=(await kv.get("community:stats"))||{totalCorrections:0};
    const currentCorrections=stats.totalCorrections||0;
    const lastCorrections=(await kv.get("twitter:weekly-recap-last-corrections")) as number|undefined;
    const correctionsDelta=lastCorrections!=null?Math.max(0,currentCorrections-lastCorrections):currentCorrections;

    if(churchAddedCount===0&&correctionsDelta===0)return null;
    const parts:string[]=[];
    if(churchAddedCount>0)parts.push(`${churchAddedCount} new church${churchAddedCount===1?"":"es"} on the map`);
    if(correctionsDelta>0)parts.push(`${correctionsDelta.toLocaleString()} data correction${correctionsDelta===1?"":"s"}`);
    const line=parts.join(", ");
    const text=`This week's community impact: ${line}. Thanks for making the map better for everyone!`;
    return text.length<=280?text:null;
  }catch(_){return null;}
}

async function runMondayRecap():Promise<{posted:boolean;type?:string;text?:string;error?:string}>{
  try{
    if(!env("TWITTER_API_KEY"))return{posted:false,error:"No Twitter credentials"};
    const dateKey=new Date().toISOString().slice(0,10);
    if(await kv.get(`twitter:weekly-recap-posted:${dateKey}`))return{posted:false,error:"Weekly recap already posted this Monday"};
    const text=await generateWeeklyRecap();
    if(!text)return{posted:false,error:"No weekly recap"};
    const result=await postTweet(text);
    await kv.set(`twitter:weekly-recap-posted:${dateKey}`,true);
    const stats=(await kv.get("community:stats"))||{totalCorrections:0};
    await kv.set("twitter:weekly-recap-last-corrections",stats.totalCorrections||0);
    const log:any[]=(await kv.get("twitter:log"))||[];
    log.unshift({eventType:"weekly_recap",entityId:`recap-${dateKey}`,text,timestamp:Date.now(),success:result.success,tweetId:result.tweetId,error:result.error});
    await kv.set("twitter:log",log.slice(0,100));
    return{posted:result.success,type:"weekly_recap",text,error:result.error};
  }catch(e){return{posted:false,error:`${e}`};}
}

// Weekend: Saturday = 1 fun fact only, Sunday = 1 church spotlight only
const SPOTLIGHT_LAST_VERIFIED_DAYS=90;
const SPOTLIGHT_LAST_VERIFIED_MS=SPOTLIGHT_LAST_VERIFIED_DAYS*24*60*60*1000;

function churchSpotlightTweet(ch:any):string{
  const st=(ch.state||"").toUpperCase();
  const sid=(ch.shortId&&/^\d{8}$/.test(ch.shortId))?ch.shortId:toShortId(ch.id||"",ch.state||"",ch.shortId);
  const url=`heresmychurch.com/US/${st.toLowerCase()}/${sid}`;
  const name=(ch.name||"A church").slice(0,80);
  const city=(ch.city||"").slice(0,40)||"a city";
  const templates=[
    (n:string,c:string,s:string,u:string)=>`This week's church spotlight: ${n} in ${c}, ${s}. ${u}`,
    (n:string,c:string,s:string,u:string)=>`Spotlight: ${n} — ${c}, ${s}. See them on the map. ${u}`,
    (n:string,c:string,s:string,u:string)=>`Church spotlight: ${n} in ${c}, ${s}. ${u}`,
  ];
  return pickTemplate(templates,ch.id||name)(name,city,st,url).slice(0,280);
}

async function runWeekendSaturday():Promise<{posted:boolean;type?:string;text?:string;error?:string}>{
  try{
    if(!env("TWITTER_API_KEY"))return{posted:false,error:"No Twitter credentials"};
    const fact=await generateFunFact();
    if(!fact)return{posted:false,error:"No fun fact"};
    const result=await postTweet(fact.text);
    const log:any[]=(await kv.get("twitter:log"))||[];
    log.unshift({eventType:"funfact",entityId:`fact-${Date.now()}`,text:fact.text,timestamp:Date.now(),success:result.success,tweetId:result.tweetId,error:result.error});
    await kv.set("twitter:log",log.slice(0,100));
    return{posted:result.success,type:"funfact",text:fact.text,error:result.error};
  }catch(e){return{posted:false,error:`${e}`};}
}

async function runWeekendSunday():Promise<{posted:boolean;type?:string;text?:string;error?:string}>{
  try{
    if(!env("TWITTER_API_KEY"))return{posted:false,error:"No Twitter credentials"};
    const meta=await getMeta();const sc:Record<string,number>=meta?.stateCounts||{};
    const stateKeys=listPopulated(sc).filter(p=>p.cc==="US"&&p.abbrev!=="DC"&&getCount(sc,p.abbrev,"US")>20).map(p=>p.abbrev);
    if(!stateKeys.length)return{posted:false,error:"No states with churches"};
    const lastSpotlightId=await kv.get("twitter:last-spotlight-church-id") as string|undefined;
    const now=Date.now();
    const eligible:any[]=[];
    const shuffled=stateKeys.sort(()=>Math.random()-0.5).slice(0,10);
    for(const st of shuffled){
      const churches=await getChurches(st);
      if(!Array.isArray(churches))continue;
      for(const ch of churches){
        if(ch.id===lastSpotlightId)continue;
        const r=churchNeedsReview(ch);
        const recentlyVerified=ch.lastVerified&&(now-(ch.lastVerified as number)<=SPOTLIGHT_LAST_VERIFIED_MS);
        if(recentlyVerified||!r.needsReview){eligible.push(ch);}
      }
      if(eligible.length>=50)break;
    }
    if(!eligible.length)return{posted:false,error:"No spotlight church"};
    const ch=eligible[Math.floor(Math.random()*eligible.length)];
    const text=churchSpotlightTweet(ch);
    const result=await postTweet(text);
    await kv.set("twitter:last-spotlight-church-id",ch.id);
    const log:any[]=(await kv.get("twitter:log"))||[];
    log.unshift({eventType:"church_spotlight",entityId:ch.id,text,timestamp:Date.now(),success:result.success,tweetId:result.tweetId,error:result.error});
    await kv.set("twitter:log",log.slice(0,100));
    return{posted:result.success,type:"church_spotlight",text,error:result.error};
  }catch(e){return{posted:false,error:`${e}`};}
}

// Saturday window 12:00–13:45 UTC; Sunday window 17:00–18:45 UTC (8 x 15min slots each)
function getWeekendWindowAndSlot(now:Date):{window:string;slot:number;dateKey:string}|null{
  const h=now.getUTCHours(),m=now.getUTCMinutes();
  const dateKey=now.toISOString().slice(0,10);
  const day=now.getUTCDay();
  if(day===6&&h>=12&&h<=13){const slot=(h-12)*4+Math.floor(m/15);return{window:"saturday",slot,dateKey};}
  if(day===0&&h>=17&&h<=18){const slot=(h-17)*4+Math.floor(m/15);return{window:"sunday",slot,dateKey};}
  return null;
}

// Random slot per window: morning 12–14 UTC, afternoon 17–19 UTC, evening 22–24 UTC (8 x 15min slots each)
function getWindowAndSlot(now:Date):{window:string;slot:number;dateKey:string}|null{
  const h=now.getUTCHours(),m=now.getUTCMinutes();
  const dateKey=now.toISOString().slice(0,10);
  const day=now.getUTCDay();
  if(day>=1&&day<=5){
    if(h>=12&&h<=13){const slot=(h-12)*4+Math.floor(m/15);return{window:"morning",slot,dateKey};}
    if(h>=17&&h<=18){const slot=(h-17)*4+Math.floor(m/15);return{window:"afternoon",slot,dateKey};}
    if(h>=22&&h<=23){const slot=(h-22)*4+Math.floor(m/15);return{window:"evening",slot,dateKey};}
  }
  return null;
}
function chosenSlotForWindow(dateKey:string,window:string):number{
  return Math.abs(hashCode(`${dateKey}-${window}`))%8;
}

// Twitter scheduled endpoint (called by GitHub Actions cron)
app.post(`${P}/twitter/scheduled`,async(c)=>{
  try{
    const body=await c.req.json().catch(()=>({}));
    const secret=env("TWITTER_WEBHOOK_SECRET")||"";
    if(!secret||body.secret!==secret)return c.json({error:"Unauthorized"},401);
    const force=body.force===true;
    const now=new Date();
    const day=now.getUTCDay();
    const dateKey=now.toISOString().slice(0,10);

    if(force){
      if(day===6){const result=await runWeekendSaturday();return c.json(result);}
      if(day===0){const result=await runWeekendSunday();return c.json(result);}
      if(day===1){const recapResult=await runMondayRecap();if(recapResult.posted)return c.json(recapResult);}
      const result=await runScheduledPost();
      return c.json(result);
    }

    // Weekend: Saturday 1 fun fact, Sunday 1 church spotlight (single slot per day)
    const weekendWs=getWeekendWindowAndSlot(now);
    if(weekendWs){
      const key=`twitter:${weekendWs.window}-posted:${weekendWs.dateKey}`;
      const alreadyPosted=await kv.get(key);
      if(alreadyPosted)return c.json({posted:false,skipped:`already posted this ${weekendWs.window}`});
      const chosen=chosenSlotForWindow(weekendWs.dateKey,weekendWs.window);
      if(weekendWs.slot!==chosen)return c.json({posted:false,skipped:"not this slot",slot:weekendWs.slot,chosen});
      const result=weekendWs.window==="saturday"?await runWeekendSaturday():await runWeekendSunday();
      if(result.posted)await kv.set(key,true);
      return c.json(result);
    }

    // Weekday: 3 windows, random slot per window. Monday morning = weekly recap slot (overrides normal post).
    const ws=getWindowAndSlot(now);
    if(ws){
      const key=`twitter:window-posted:${ws.dateKey}:${ws.window}`;
      const alreadyPosted=await kv.get(key);
      if(alreadyPosted)return c.json({posted:false,skipped:"already posted this window"});
      const chosen=chosenSlotForWindow(ws.dateKey,ws.window);
      if(ws.slot!==chosen)return c.json({posted:false,skipped:"not this slot",slot:ws.slot,chosen});
      if(day===1&&ws.window==="morning"){
        const recapAlready=await kv.get(`twitter:weekly-recap-posted:${ws.dateKey}`);
        if(!recapAlready){
          const recapResult=await runMondayRecap();
          if(recapResult.posted){
            await kv.set(key,true);
            return c.json(recapResult);
          }
        }
      }
      const result=await runScheduledPost();
      if(result.posted)await kv.set(key,true);
      return c.json(result);
    }
    // This can happen when the workflow is manually triggered without force, or when called outside windows.
    return c.json({
      posted:false,
      skipped:"outside scheduled windows",
      nowUtc: now.toISOString(),
      dayUtc: day,
    });
  }catch(e){return serverError(c,e);}
});

// Twitter queue deploy (called by GitHub Actions on push)
app.post(`${P}/twitter/queue-deploy`,async(c)=>{
  try{
    const body=await c.req.json();
    const secret=env("TWITTER_WEBHOOK_SECRET")||"";
    if(!secret||body.secret!==secret)return c.json({error:"Unauthorized"},401);
    await queueDeploy(body.message||"improvements");
    return c.json({success:true,queued:true});
  }catch(e){return serverError(c,e);}
});

// Twitter status/debug route
app.get(`${P}/twitter/status`,async(c)=>{
  try{
    const secret=c.req.query("secret")||"";
    const expected=env("TWITTER_WEBHOOK_SECRET")||"";
    if(!expected||secret!==expected)return c.json({error:"Unauthorized"},401);
    const log=(await kv.get("twitter:log"))||[];
    const daily=await getDaily();
    const milestones=(await kv.get("twitter:milestones"))||{};
    const churchQueue:any[]=(await kv.get("twitter:church-queue"))||[];
    const deployQueue:any[]=(await kv.get("twitter:deploy-queue"))||[];
    return c.json({recentTweets:log.slice(0,20),daily,milestones,queues:{churches:churchQueue.length,deploys:deployQueue.length}});
  }catch(e){return serverError(c,e);}
});

// Twitter admin reset route — clears queues and milestone tracking state
app.post(`${P}/twitter/admin/reset`,async(c)=>{
  try{
    const body=await c.req.json().catch(()=>({}));
    const secret=String(body.secret||"");
    const expected=env("TWITTER_WEBHOOK_SECRET")||"";
    if(!expected||secret!==expected)return c.json({error:"Unauthorized"},401);

    const cleared:{deployQueue:boolean;churchQueue:boolean;milestones:boolean}={
      deployQueue:false,
      churchQueue:false,
      milestones:false,
    };

    await kv.set("twitter:deploy-queue",[]);
    cleared.deployQueue=true;

    await kv.set("twitter:church-queue",[]);
    cleared.churchQueue=true;

    await kv.set("twitter:milestones",{national:[],states:{},accuracy:{},community:[]});
    cleared.milestones=true;

    return c.json({success:true,cleared});
  }catch(e){return serverError(c,e);}
});

// ── One-time migration: apply all pending corrections & merge pending churches ──
app.post(`${P}/migrate/apply-pending`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    let correctionsApplied=0,churchesMerged=0;
    // 1. Apply all pending corrections (skip sensitive fields — those need moderator approval)
    const allSuggestions=await kv.getByPrefix("suggestions:");
    const toDefer:{st:string;churches:any[];churchId:string;corrections:Record<string,any>}[]=[];
    if(Array.isArray(allSuggestions)){
      for(const entry of allSuggestions){
        if(!entry||!Array.isArray(entry.submissions)||!entry.churchId)continue;
        const con=consensus(entry.submissions);
        // Filter out sensitive fields from auto-apply
        const safeCon:Record<string,any>={};
        for(const[f,d]of Object.entries(con)){if(!SENSITIVE_FIELDS.includes(f))safeCon[f]=d;}
        if(!Object.keys(safeCon).length)continue;
        const applied=await applyApprovedCorrections(entry.churchId,safeCon);
        if(applied.updated&&applied.state&&applied.churches&&applied.corrections){correctionsApplied++;toDefer.push({st:applied.state,churches:applied.churches,churchId:entry.churchId,corrections:applied.corrections});}
      }
    }
    for(const d of toDefer){await runDeferredIndexAndStats(d.st,d.churches,d.churchId,d.corrections);}
    // 2. Merge all pending churches into main data
    const states=["AL","AK","AZ","AR","CA","CO","CT","DE","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD","MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC","SD","TN","TX","UT","VT","VA","WA","WV","WI","WY","DC"];
    for(const st of states){
      const store=await getPending(st);
      if(!store||!Array.isArray(store.churches)||!store.churches.length)continue;
      const mainChurches=(await getChurches(st))||[];
      if(!Array.isArray(mainChurches))continue;
      let added=false;
      for(const pc of store.churches){
        pc.approved=true;
        // Check for duplicates by name+location
        const exists=mainChurches.some((mc:any)=>mc.name?.trim().toLowerCase()===pc.name?.trim().toLowerCase()&&Math.abs((mc.lat||0)-(pc.lat||0))<0.001&&Math.abs((mc.lng||0)-(pc.lng||0))<0.001);
        if(exists)continue;
        mainChurches.push({id:pc.id,shortId:pc.shortId||toShortId(pc.id,st),name:pc.name,address:pc.address,city:pc.city,state:st,lat:pc.lat,lng:pc.lng,denomination:pc.denomination,attendance:pc.attendance,website:pc.website,serviceTimes:pc.serviceTimes,languages:pc.languages,ministries:pc.ministries,pastorName:pc.pastorName,phone:pc.phone,email:pc.email,lastVerified:Date.now()});
        churchesMerged++;added=true;
      }
      if(added){const unique=addShortIdsUnique(mainChurches,st);await setChurches(st,unique,undefined,mainChurches);await writeIdx(st,unique);}
      await setPending(st,store);
    }
    return c.json({success:true,correctionsApplied,churchesMerged});
  }catch(e){return serverError(c,e);}
});

// ── Seasonal Report endpoint ──

const BILINGUAL_NAME_PATS=[
  {p:/\biglesia\b/i,lang:"Spanish"},{p:/\bcristiana?\b/i,lang:"Spanish"},{p:/\bhispana?\b/i,lang:"Spanish"},
  {p:/\blatino?a?\b/i,lang:"Spanish"},{p:/\bcomunidad\b/i,lang:"Spanish"},{p:/\bdios\b/i,lang:"Spanish"},
  {p:/한인|한국|교회/i,lang:"Korean"},{p:/\bkorean\b/i,lang:"Korean"},
  {p:/中[华文国]|華人|教會/i,lang:"Chinese"},{p:/\bchinese\b/i,lang:"Chinese"},
  {p:/\bvietnamese\b/i,lang:"Vietnamese"},{p:/việt|giáo\s*xứ/i,lang:"Vietnamese"},
  {p:/\bhaitian\b/i,lang:"Haitian Creole"},{p:/\bethiopian|eritrean\b/i,lang:"Amharic"},
  {p:/\bfilipino|tagalog\b/i,lang:"Tagalog"},{p:/\barabic?\b/i,lang:"Arabic"},
  {p:/\bbilingual\b/i,lang:"Bilingual"},{p:/\bmulticultural|multi-ethnic\b/i,lang:"Multilingual"},
  {p:/\bigreja\b/i,lang:"Portuguese"},{p:/\bbrasileir[oa]\b/i,lang:"Portuguese"},
];

function detectLanguages(ch:any):string[]{
  if(ch.languages&&Array.isArray(ch.languages)&&ch.languages.length>1)return ch.languages.filter((l:string)=>l!=="English");
  const langs=new Set<string>();
  for(const{p,lang}of BILINGUAL_NAME_PATS){if(p.test(ch.name||""))langs.add(lang);}
  return [...langs];
}

const STATE_NAMES_MAP:Record<string,string>={AL:"Alabama",AK:"Alaska",AZ:"Arizona",AR:"Arkansas",CA:"California",CO:"Colorado",CT:"Connecticut",DE:"Delaware",FL:"Florida",GA:"Georgia",HI:"Hawaii",ID:"Idaho",IL:"Illinois",IN:"Indiana",IA:"Iowa",KS:"Kansas",KY:"Kentucky",LA:"Louisiana",ME:"Maine",MD:"Maryland",MA:"Massachusetts",MI:"Michigan",MN:"Minnesota",MS:"Mississippi",MO:"Missouri",MT:"Montana",NE:"Nebraska",NV:"Nevada",NH:"New Hampshire",NJ:"New Jersey",NM:"New Mexico",NY:"New York",NC:"North Carolina",ND:"North Dakota",OH:"Ohio",OK:"Oklahoma",OR:"Oregon",PA:"Pennsylvania",RI:"Rhode Island",SC:"South Carolina",SD:"South Dakota",TN:"Tennessee",TX:"Texas",UT:"Utah",VT:"Vermont",VA:"Virginia",WA:"Washington",WV:"West Virginia",WI:"Wisconsin",WY:"Wyoming"};
const COUNTRY_NAMES_MAP:Record<string,string>={
  US:"United States",CA:"Canada",GB:"United Kingdom",IE:"Ireland",FR:"France",DE:"Germany",
  NL:"Netherlands",BE:"Belgium",ES:"Spain",IT:"Italy",PT:"Portugal",AT:"Austria",CH:"Switzerland",
  SE:"Sweden",NO:"Norway",DK:"Denmark",FI:"Finland",PL:"Poland",AU:"Australia",WORLD:"Worldwide",
};
function regionDisplayName(abbrev:string):string{
  const k=(abbrev||"").toUpperCase();
  return STATE_NAMES_MAP[k]||INTL_REGIONS[k]?.n||gS(k)?.n||k;
}
function countryDisplayName(cc:string):string{
  const k=(cc||"").toUpperCase();
  return COUNTRY_NAMES_MAP[k]||k;
}
function isReportCountryCode(cc:string):boolean{
  const k=(cc||"").toUpperCase();
  if(k==="WORLD")return true;
  return (REVIEW_STATS_COUNTRY_CODES as readonly string[]).includes(k);
}
/** KV key for country/world reports. US national also keeps legacy `report:{slug}`. */
function countryReportCacheKey(cc:string,slug:string):string{
  const k=cc.toUpperCase();
  if(k==="WORLD")return `report:WORLD:${slug}`;
  if(k==="US")return `report:${slug}`;
  return `report:${k}:${slug}`;
}
type ReportComputeScope=
  |{type:"national"}
  |{type:"state";stateAbbrev:string}
  |{type:"country";countryCode:string}
  |{type:"world"};

// Denomination grouping (same logic as frontend)
const DENOM_GROUPS:[string,string[]][]=[
  ["Catholic",["Catholic"]],["Baptist",["Baptist"]],["Methodist",["Methodist","Wesleyan"]],
  ["Lutheran",["Lutheran"]],["Presbyterian",["Presbyterian"]],["Episcopal",["Episcopal","Anglican"]],
  ["Pentecostal",["Pentecostal","Foursquare","Full Gospel","Apostolic","Church of God in Christ","COGIC"]],
  ["Assemblies of God",["Assemblies of God","Assembly of God"]],["Church of Christ",["Church of Christ"]],
  ["Church of God",["Church of God"]],["Orthodox",["Orthodox","Coptic","Antiochian"]],
  ["Seventh-day Adventist",["Seventh-day Adventist"]],
  ["Evangelical",["Evangelical","Alliance","Moravian","Evangelical Free","EFCA","Free Church"]],
  ["Nazarene",["Nazarene"]],["Congregational",["Congregational"]],
  ["Mennonite",["Mennonite","Brethren","Hutterite"]],["Reformed",["Reformed"]],
  ["Covenant",["Covenant"]],["Salvation Army",["Salvation Army"]],
  ["Non-denominational",["Non-denominational","Nondenominational","Non denominational","Calvary Chapel","Vineyard","Bible Church","Bible Fellowship","Community Church","Independent"]],
  ["Unspecified",["Other","Unknown"]],
];
function getDenomGroup(d:string):string{
  for(const[label,matches]of DENOM_GROUPS){if(matches.some(m=>d.includes(m)))return label;}
  return "Unspecified";
}

function hasWebsiteField(c:any):boolean{
  const w=(c.website||"").trim();
  if(!w)return false;
  return /^https?:\/\//i.test(w)||/^www\./i.test(w)||(/\./.test(w)&&w.length>4);
}
function hasPhoneField(c:any):boolean{
  const p=(c.phone||"").replace(/\D/g,"");
  return p.length>=10;
}
function medianFromSortedArray(sorted:number[]):number{
  if(!sorted.length)return 0;
  const n=sorted.length;
  if(n%2===1)return sorted[(n-1)/2];
  return (sorted[n/2-1]+sorted[n/2])/2;
}
function quantileSorted(sorted:number[],q:number):number{
  if(!sorted.length)return 0;
  const pos=(sorted.length-1)*q;
  const base=Math.floor(pos);
  const rest=pos-base;
  const v0=sorted[base];
  const v1=sorted[base+1];
  if(v1===undefined)return v0;
  return v0+rest*(v1-v0);
}

/** Cross-state snapshot from `churches:meta` stateCounts (DC merged into MD). State reports only. */
function buildStatePeerComparison(sc:Record<string,number>,stateAbbrev:string):{
  churchCount:number;
  rankByChurchCount:number|null;
  statesRankedByCount:number;
  churchesPer10k:number;
  rankByDensity:number|null;
  statesRankedByDensity:number;
  medianChurchCount:number;
  medianChurchesPer10k:number;
  totalUsMappedChurches:number;
  pctOfUsMappedChurches:number;
  leaderCount:{abbrev:string;name:string;count:number};
  leaderDensity:{abbrev:string;name:string;churchesPer10k:number};
  peersMoreChurches:{abbrev:string;name:string;count:number}[];
  peersFewerChurches:{abbrev:string;name:string;count:number}[];
  peersHigherDensity:{abbrev:string;name:string;churchesPer10k:number}[];
  peersLowerDensity:{abbrev:string;name:string;churchesPer10k:number}[];
}|null{
  const st=stateAbbrev.toUpperCase();
  if(!/^[A-Z]{2}$/.test(st))return null;
  const codes=US_STATES_LIST.filter((a)=>a!=="DC");
  type Row={abbrev:string;name:string;count:number;pop:number;churchesPer10k:number};
  const rows:Row[]=codes.map((abbrev)=>({
    abbrev,
    name:STATE_NAMES_MAP[abbrev]||abbrev,
    count:sc[abbrev]||0,
    pop:statePopulation(abbrev),
    churchesPer10k:0,
  })).map((r)=>({
    ...r,
    churchesPer10k:r.pop>0&&r.count>0?Math.round((r.count/r.pop)*10000*100)/100:0,
  }));
  const totalUsMappedChurches=rows.reduce((s,r)=>s+r.count,0);
  const mine=rows.find((r)=>r.abbrev===st);
  if(!mine)return null;
  const churchCount=mine.count;
  const churchesPer10k=mine.churchesPer10k;
  const byCount=[...rows].filter((r)=>r.count>0).sort((a,b)=>b.count-a.count);
  const rankByChurchCount=churchCount>0?byCount.findIndex((r)=>r.abbrev===st)+1:null;
  const statesRankedByCount=byCount.length;
  const byDensity=[...rows].filter((r)=>r.pop>0&&r.churchesPer10k>0).sort((a,b)=>b.churchesPer10k-a.churchesPer10k);
  const rankByDensity=churchesPer10k>0?byDensity.findIndex((r)=>r.abbrev===st)+1:null;
  const statesRankedByDensity=byDensity.length;
  const countsSorted=byCount.map((r)=>r.count).sort((a,b)=>a-b);
  const medianChurchCount=medianFromSortedArray(countsSorted);
  const densSorted=byDensity.map((r)=>r.churchesPer10k).sort((a,b)=>a-b);
  const medianChurchesPer10k=medianFromSortedArray(densSorted);
  const pctOfUsMappedChurches=totalUsMappedChurches>0?Math.round((churchCount/totalUsMappedChurches)*1000)/10:0;
  const lc=byCount[0];
  const ld=byDensity[0];
  const leaderCount=lc?{abbrev:lc.abbrev,name:lc.name,count:lc.count}:{abbrev:"",name:"",count:0};
  const leaderDensity=ld?{abbrev:ld.abbrev,name:ld.name,churchesPer10k:ld.churchesPer10k}:{abbrev:"",name:"",churchesPer10k:0};
  const idx=byCount.findIndex((r)=>r.abbrev===st);
  const peersMoreChurches=idx>0?byCount.slice(Math.max(0,idx-2),idx).reverse().map((r)=>({abbrev:r.abbrev,name:r.name,count:r.count})):[];
  const peersFewerChurches=idx>=0&&idx<byCount.length-1?byCount.slice(idx+1,idx+3).map((r)=>({abbrev:r.abbrev,name:r.name,count:r.count})):[];
  const idd=byDensity.findIndex((r)=>r.abbrev===st);
  const peersHigherDensity=idd>0?byDensity.slice(Math.max(0,idd-2),idd).reverse().map((r)=>({abbrev:r.abbrev,name:r.name,churchesPer10k:r.churchesPer10k})):[];
  const peersLowerDensity=idd>=0&&idd<byDensity.length-1?byDensity.slice(idd+1,idd+3).map((r)=>({abbrev:r.abbrev,name:r.name,churchesPer10k:r.churchesPer10k})):[];
  return{
    churchCount,
    rankByChurchCount,
    statesRankedByCount,
    churchesPer10k,
    rankByDensity,
    statesRankedByDensity,
    medianChurchCount,
    medianChurchesPer10k,
    totalUsMappedChurches,
    pctOfUsMappedChurches,
    leaderCount,
    leaderDensity,
    peersMoreChurches,
    peersFewerChurches,
    peersHigherDensity,
    peersLowerDensity,
  };
}

/** World reports merge cached country reports so we never load every church worldwide into one worker. */
async function computeWorldReportFromCountryCaches(slug:string):Promise<any>{
  const meta=await getMeta();
  const sc:Record<string,number>={...(meta?.stateCounts||{})};
  const populatedCc=new Set(listPopulated(sc).map(p=>p.cc));
  const codes=(REVIEW_STATS_COUNTRY_CODES as readonly string[]).filter(cc=>populatedCc.has(cc));
  const keys=codes.map(cc=>countryReportCacheKey(cc,slug));
  const vals=await kv.mget(keys);
  const countryReports:{cc:string;report:any}[]=[];
  for(let i=0;i<codes.length;i++){
    const cc=codes[i];
    let report=vals[i];
    if(!(report&&typeof report==="object"&&report.slug)){
      if(cc==="US"){
        // Full US recompute often hits worker memory limits; reuse the latest cached national report.
        const fallbacks=[`report:${slug}`,`report:US:${slug}`,`report:launch-2026`,`report:US:launch-2026`];
        const fb=await kv.mget(fallbacks);
        report=fb.find((v:any)=>v&&typeof v==="object"&&v.slug);
      }else{
        const prev=previousSlugFor(slug);
        if(prev){
          const prevRep=await kv.get(countryReportCacheKey(cc,prev));
          if(prevRep&&typeof prevRep==="object"&&prevRep.slug)report=prevRep;
        }
        if(!(report&&typeof report==="object"&&report.slug)){
          try{
            report=await computeSeasonalReport(slug,{type:"country",countryCode:cc});
            try{await kv.set(countryReportCacheKey(cc,slug),report);}catch(_){}
          }catch(_e){report=null;}
        }
      }
    }
    if(report&&typeof report==="object"&&report.slug)countryReports.push({cc,report});
  }
  if(!countryReports.length)throw new Error("No country reports available to build world report");

  let totalChurches=0,totalAttendance=0,totalNeedsReview=0,totalMissingAddr=0,totalMissingSvc=0,totalMissingDenom=0;
  let nWebsite=0,nPhone=0,nContact=0,nHasSvc=0,nCampus=0,nWithMinistries=0,nFootprint=0,nVerified90=0,nVerified365=0;
  let totalCorrections=0,improvedTotal=0,totalBilingual=0,populationRepresented=0;
  const denomCounts:Record<string,number>={};
  const langCounts:Record<string,number>={};
  const ministryCounts:Record<string,number>={};
  const dominantByState:Record<string,{denomination:string;count:number;pct:number}>={};
  const byStateBreakdown:Record<string,{top:{denomination:string;count:number;pct:number}[];least:{denomination:string;count:number;pct:number}|null}>={};
  const stateRankings:any[]=[];
  const dataQualityStates:any[]=[];
  const topBilingualStates:any[]=[];
  const largest:any[]=[];
  const smallest:any[]=[];
  const attendanceSamples:number[]=[];

  for(const{cc,report}of countryReports){
    const bp=report.bigPicture||{};
    const dq=report.dataQuality||{};
    const dv=report.diversity||{};
    const dn=report.denominations||{};
    const gd=report.geoDensity||{};
    const comm=report.community||{};
    const tc=bp.totalChurches||0;
    totalChurches+=tc;
    totalAttendance+=(bp.totalAttendanceEstimate||0);
    populationRepresented+=(bp.populationRepresented||0);
    totalNeedsReview+=(dq.totalNeedsReview||Math.round((dq.pctNeedsReview||0)/100*tc));
    totalCorrections+=(comm.totalCorrections||0);
    improvedTotal+=(comm.churchesImproved||0);
    totalBilingual+=(dv.bilingualChurches||0);
    // Reconstruct absolute field counts from percentages when needed
    const abs=(pct:number|undefined)=>Math.round(((pct||0)/100)*tc);
    nWebsite+=abs(dq.pctWithWebsite);
    nPhone+=abs(dq.pctWithPhone);
    nContact+=abs(dq.pctWithContactPath);
    nHasSvc+=abs(dq.pctWithServiceTimes);
    nCampus+=(dq.campusCount||abs(dq.campusPct));
    nWithMinistries+=abs(dq.pctWithMinistries);
    nFootprint+=abs(dq.pctWithBuildingFootprint);
    nVerified90+=abs(dq.pctVerifiedLast90Days);
    nVerified365+=abs(dq.pctVerifiedLast365Days);
    for(const f of(dq.missingByField||[])){
      const field=String(f.field||"");
      if(field==="Address")totalMissingAddr+=(f.count||0);
      else if(field==="Service Times")totalMissingSvc+=(f.count||0);
      else if(field==="Denomination")totalMissingDenom+=(f.count||0);
    }
    for(const d of(dn.national||[]))denomCounts[d.name]=(denomCounts[d.name]||0)+(d.count||0);
    for(const l of(dv.languageDistribution||[]))langCounts[l.language]=(langCounts[l.language]||0)+(l.count||0);
    for(const m of(dq.topMinistries||[]))ministryCounts[m.name]=(ministryCounts[m.name]||0)+(m.count||0);
    const topDenom=(dn.national||[]).find((d:any)=>d.name!=="Unspecified")||(dn.national||[])[0];
    if(topDenom){
      dominantByState[cc]={denomination:topDenom.name,count:topDenom.count,pct:topDenom.pct};
      const filtered=(dn.national||[]).filter((d:any)=>d.name!=="Unspecified"&&d.count>0);
      byStateBreakdown[cc]={
        top:filtered.slice(0,2).map((d:any)=>({denomination:d.name,count:d.count,pct:d.pct})),
        least:filtered.length>=2?{denomination:filtered[filtered.length-1].name,count:filtered[filtered.length-1].count,pct:filtered[filtered.length-1].pct}:null,
      };
    }
    const nat=gd.national||{};
    const per10k=typeof nat.churchesPer10k==="number"?nat.churchesPer10k:0;
    stateRankings.push({
      abbrev:cc,name:countryDisplayName(cc),churchCount:tc,churchesPer10k:per10k,
      pctComplete:tc>0?Math.round(((tc-(dq.totalNeedsReview||Math.round((dq.pctNeedsReview||0)/100*tc)))/tc)*1000)/10:0,
      corrections:comm.totalCorrections||0,
    });
    dataQualityStates.push({
      abbrev:cc,name:countryDisplayName(cc),total:tc,
      needsReview:dq.totalNeedsReview||Math.round((dq.pctNeedsReview||0)/100*tc),
      pct:dq.pctNeedsReview||0,
    });
    if(dv.bilingualPct!=null){
      topBilingualStates.push({abbrev:cc,name:countryDisplayName(cc),pct:dv.bilingualPct,count:dv.bilingualChurches||0});
    }
    for(const s of(report.spotlights?.largest||[]))largest.push(s);
    for(const s of(report.spotlights?.smallest||[]))smallest.push(s);
    if(dq.attendanceMedian>0)attendanceSamples.push(dq.attendanceMedian);
  }

  stateRankings.sort((a,b)=>b.churchCount-a.churchCount);
  dataQualityStates.sort((a,b)=>a.pct-b.pct);
  topBilingualStates.sort((a,b)=>b.pct-a.pct);
  largest.sort((a,b)=>(b.attendance||0)-(a.attendance||0));
  smallest.sort((a,b)=>(a.attendance||0)-(b.attendance||0));
  const denomNational=Object.entries(denomCounts).map(([name,count])=>({name,count,pct:totalChurches>0?Math.round(count/totalChurches*1000)/10:0})).sort((a,b)=>b.count-a.count);
  const langDist=Object.entries(langCounts).map(([language,count])=>({language,count})).sort((a,b)=>b.count-a.count);
  const topMinistries=Object.entries(ministryCounts).map(([name,count])=>({name,count,pct:nWithMinistries>0?Math.round(count/nWithMinistries*1000)/10:0})).sort((a,b)=>b.count-a.count).slice(0,18);
  const pctNeedsReview=totalChurches>0?Math.round(totalNeedsReview/totalChurches*1000)/10:0;
  const pct=(n:number)=>{
    if(totalChurches<=0)return 0;
    const raw=n/totalChurches*100;
    if(n>0&&raw<0.1)return 0.1;
    if(n<totalChurches&&raw>99.9)return 99.9;
    return Math.round(raw*10)/10;
  };
  const parts=slug.split("-");
  const season=parts[0] as "launch"|"spring"|"summer"|"fall"|"winter";
  const year=parseInt(parts[1],10);
  const seasonLabel=seasonTitle(season,year);
  const attendanceMedian=attendanceSamples.length?Math.round(attendanceSamples.reduce((s,v)=>s+v,0)/attendanceSamples.length):0;

  return{
    slug,
    scope:"world",
    countryCode:"WORLD",
    title:`Worldwide ${seasonLabel}`,
    subtitle:"The State of Churches Worldwide",
    season,
    year,
    generatedAt:new Date().toISOString(),
    bigPicture:{
      totalChurches,
      statesPopulated:countryReports.length,
      totalAttendanceEstimate:totalAttendance,
      populationRepresented,
      populationRepresentedMillions:Math.round(populationRepresented/1e5)/10,
    },
    community:{
      totalCorrections,
      churchesImproved:improvedTotal,
      correctionsPerThousandChurches:totalChurches>0?Math.round(totalCorrections/totalChurches*1000*100)/100:0,
    },
    dataQuality:{
      pctNeedsReview,totalNeedsReview,
      missingByField:[
        {field:"Address",count:totalMissingAddr,pct:pct(totalMissingAddr)},
        {field:"Website",count:Math.max(0,totalChurches-nWebsite),pct:pct(Math.max(0,totalChurches-nWebsite))},
        {field:"Service Times",count:totalMissingSvc,pct:pct(totalMissingSvc)},
        {field:"Denomination",count:totalMissingDenom,pct:pct(totalMissingDenom)},
      ],
      stateBreakdown:dataQualityStates,
      pctWithWebsite:pct(nWebsite),
      pctWithPhone:pct(nPhone),
      pctWithContactPath:pct(nContact),
      pctWithServiceTimes:pct(nHasSvc),
      campusCount:nCampus,
      campusPct:pct(nCampus),
      pctWithMinistries:pct(nWithMinistries),
      topMinistries,
      pctVerifiedLast90Days:pct(nVerified90),
      pctVerifiedLast365Days:pct(nVerified365),
      pctWithBuildingFootprint:pct(nFootprint),
      attendanceMedian,
      attendanceP25:attendanceMedian,
      attendanceP75:attendanceMedian,
    },
    geoDensity:{
      national:{peoplePer:totalChurches>0&&populationRepresented>0?Math.round(populationRepresented/totalChurches):0,churchesPer10k:totalChurches>0&&populationRepresented>0?Math.round(totalChurches/populationRepresented*10000*100)/100:0},
      mostChurched:stateRankings.filter(s=>s.churchesPer10k>0).sort((a,b)=>b.churchesPer10k-a.churchesPer10k).slice(0,10).map(s=>({abbrev:s.abbrev,name:s.name,churchesPer10k:s.churchesPer10k,peoplePer:s.churchesPer10k>0?Math.round(10000/s.churchesPer10k):0})),
      leastChurched:stateRankings.filter(s=>s.churchesPer10k>0).sort((a,b)=>a.churchesPer10k-b.churchesPer10k).slice(0,10).map(s=>({abbrev:s.abbrev,name:s.name,churchesPer10k:s.churchesPer10k,peoplePer:s.churchesPer10k>0?Math.round(10000/s.churchesPer10k):0})),
      stateMetrics:Object.fromEntries(stateRankings.map(s=>[s.abbrev,{churches:s.churchCount,population:0,churchesPer10k:s.churchesPer10k,peoplePer:s.churchesPer10k>0?Math.round(10000/s.churchesPer10k):0}])),
    },
    denominations:{
      national:denomNational,
      dominantByState,
      byStateBreakdown,
      regionalPatterns:[],
    },
    diversity:{
      bilingualChurches:totalBilingual,
      bilingualPct:totalChurches>0?Math.round(totalBilingual/totalChurches*1000)/10:0,
      languageDistribution:langDist,
      topBilingualStates:topBilingualStates.slice(0,10),
    },
    spotlights:{largest:largest.slice(0,10),smallest:smallest.slice(0,10)},
    stateRankings,
  };
}

async function computeSeasonalReport(slug:string,scope:ReportComputeScope={type:"national"}):Promise<any>{
  if(scope.type==="world")return computeWorldReportFromCountryCaches(slug);
  const meta=await getMeta();
  const sc:Record<string,number>={...(meta?.stateCounts||{})};
  const isWorld=false;
  const isStateScope=scope.type==="state";
  const stateScopeAbbrev=isStateScope?scope.stateAbbrev.toUpperCase():null;
  let reportCountryCode:string|null=null;
  let populatedStates:string[]=[];
  if(isStateScope){
    reportCountryCode="US";
    populatedStates=getCount(sc,stateScopeAbbrev!,"US")>0?[stateScopeAbbrev!]:[];
  }else{
    const cc=scope.type==="country"?scope.countryCode.toUpperCase():"US";
    reportCountryCode=cc;
    if(cc==="US"){
      populatedStates=listPopulated(sc).filter(p=>p.cc==="US").map(p=>p.abbrev).filter(a=>a!=="DC");
      if(listPopulated(sc).some(p=>p.cc==="US"&&p.abbrev==="DC")&&!populatedStates.includes("MD"))populatedStates.push("MD");
    }else{
      populatedStates=listPopulated(sc).filter(p=>p.cc===cc).map(p=>p.abbrev);
    }
  }

  // Aggregate data in a single pass over all churches
  let totalChurches=0,totalAttendance=0;
  let totalNeedsReview=0,totalMissingAddr=0,totalMissingSvc=0,totalMissingDenom=0;
  const denomCounts:Record<string,number>={};
  const denomByState:Record<string,Record<string,number>>={};
  const langCounts:Record<string,number>={};
  const bilingualByState:Record<string,{total:number;bilingual:number}>={};
  const stateChurchCounts:Record<string,number>={};
  const stateReview:Record<string,{total:number;needsReview:number}>={};
  const largest:{name:string;state:string;city:string;attendance:number;denomination:string;id:string;shortId?:string}[]=[];
  const smallest:{name:string;state:string;city:string;attendance:number;denomination:string;id:string;shortId?:string}[]=[];
  let nWebsite=0,nPhone=0,nContact=0,nHasSvc=0,nCampus=0,nWithMinistries=0,nFootprint=0,nVerified90=0,nVerified365=0;
  const ministryCounts:Record<string,number>={};
  const attendanceList:number[]=[];
  const nowMs=Date.now();
  const d90=90*864e5,d365=365*864e5;

  /** Per-county aggregates (state-scoped reports only) */
  const denomByCounty:Record<string,Record<string,number>>={};
  const countyReview:Record<string,{total:number;needsReview:number}>={};
  const bilingualByCounty:Record<string,{total:number;bilingual:number}>={};
  /** Map church id → county FIPS (state-scoped only; for per-county correction counts) */
  const churchIdToCountyFips:Record<string,string>={};

  let countyEntries:Awaited<ReturnType<typeof loadCountyEntriesForState>>|null=null;
  if(stateScopeAbbrev){
    try{
      countyEntries=await loadCountyEntriesForState(stateScopeAbbrev);
    }catch(_e){
      countyEntries=[];
    }
  }

  const BATCH=10;
  for(let i=0;i<populatedStates.length;i+=BATCH){
    const batch=populatedStates.slice(i,i+BATCH);
    const keys=batch.map(st=>churchesKey(regionCountry(st),st));
    const values=await kv.mget(keys);
    for(let j=0;j<batch.length;j++){
      const st=batch[j];
      let ch:any[]=values[j];
      if(!Array.isArray(ch)||!ch.length){stateChurchCounts[st]=0;stateReview[st]={total:0,needsReview:0};continue;}
      ch=addShortIdsUnique(ch,st);
      stateChurchCounts[st]=ch.length;
      let stNR=0;
      if(!denomByState[st])denomByState[st]={};
      if(!bilingualByState[st])bilingualByState[st]={total:ch.length,bilingual:0};
      else bilingualByState[st].total=ch.length;

      for(const c of ch){
        totalChurches++;
        totalAttendance+=(c.attendance||0);
        // Review stats
        const r=churchNeedsReview(c);
        if(r.needsReview){totalNeedsReview++;stNR++;}
        if(r.missingAddress)totalMissingAddr++;
        if(isServiceTimesMissing(c.serviceTimes))totalMissingSvc++;
        {const d=(c.denomination||"").trim();if(!d||d==="Unknown"||d==="Other")totalMissingDenom++;}
        // Denomination
        const dg=getDenomGroup(c.denomination||"");
        denomCounts[dg]=(denomCounts[dg]||0)+1;
        denomByState[st][dg]=(denomByState[st][dg]||0)+1;
        // Languages
        const langs=detectLanguages(c);
        if(langs.length>0){
          bilingualByState[st].bilingual++;
          for(const l of langs)langCounts[l]=(langCounts[l]||0)+1;
        }
        // Per-county buckets (state-scoped report only)
        if(stateScopeAbbrev&&countyEntries&&countyEntries.length>0){
          const lng=Number(c.lng??c.lon),lat=Number(c.lat);
          if(Number.isFinite(lng)&&Number.isFinite(lat)){
            const cf=findCountyFips(countyEntries,lng,lat);
            if(cf){
              if(!denomByCounty[cf])denomByCounty[cf]={};
              denomByCounty[cf][dg]=(denomByCounty[cf][dg]||0)+1;
              if(!countyReview[cf])countyReview[cf]={total:0,needsReview:0};
              countyReview[cf].total++;
              if(r.needsReview)countyReview[cf].needsReview++;
              if(!bilingualByCounty[cf])bilingualByCounty[cf]={total:0,bilingual:0};
              bilingualByCounty[cf].total++;
              if(langs.length>0)bilingualByCounty[cf].bilingual++;
              const cid=typeof c.id==="string"?c.id:"";
              if(cid)churchIdToCountyFips[cid.toUpperCase()]=cf;
            }
          }
        }
        // Track largest/smallest
        const entry={
          name:c.name||"Unknown",
          state:st,
          city:c.city||"",
          attendance:c.attendance||0,
          denomination:c.denomination||"",
          id:typeof c.id==="string"?c.id:"",
          shortId:c.shortId!=null&&c.shortId!==undefined?String(c.shortId):undefined,
        };
        if(largest.length<10)largest.push(entry);
        else{const minIdx=largest.reduce((mi,v,i,a)=>v.attendance<a[mi].attendance?i:mi,0);if(entry.attendance>largest[minIdx].attendance)largest[minIdx]=entry;}
        if(entry.attendance>0){
          if(smallest.length<10)smallest.push(entry);
          else{const maxIdx=smallest.reduce((mi,v,i,a)=>v.attendance>a[mi].attendance?i:mi,0);if(entry.attendance<smallest[maxIdx].attendance)smallest[maxIdx]=entry;}
        }
        // Transparency: discoverability, campuses, ministries, footprint, verification, attendance distribution
        if(hasWebsiteField(c))nWebsite++;
        if(hasPhoneField(c))nPhone++;
        if(hasWebsiteField(c)||hasPhoneField(c))nContact++;
        if(!isServiceTimesMissing(c.serviceTimes))nHasSvc++;
        if(c.homeCampusId)nCampus++;
        if(Array.isArray(c.ministries)&&c.ministries.length>0){
          nWithMinistries++;
          for(const m of c.ministries){
            const key=String(m||"").trim().slice(0,80)||"Other";
            ministryCounts[key]=(ministryCounts[key]||0)+1;
          }
        }
        if((c.buildingSqft||0)>0)nFootprint++;
        const lv=c.lastVerified;
        if(typeof lv==="number"&&lv>0){
          const age=nowMs-lv;
          if(age<=d90)nVerified90++;
          if(age<=d365)nVerified365++;
        }
        const attNum=c.attendance||0;
        if(attNum>0)attendanceList.push(attNum);
      }
      stateReview[st]={total:ch.length,needsReview:stNR};
    }
  }
  largest.sort((a,b)=>b.attendance-a.attendance);
  smallest.sort((a,b)=>a.attendance-b.attendance);
  attendanceList.sort((a,b)=>a-b);
  const attendanceMedian=Math.round(medianFromSortedArray(attendanceList));
  const attendanceP25=Math.round(quantileSorted(attendanceList,0.25));
  const attendanceP75=Math.round(quantileSorted(attendanceList,0.75));

  // Denomination national
  const denomNational=Object.entries(denomCounts).map(([name,count])=>({name,count,pct:totalChurches>0?Math.round(count/totalChurches*1000)/10:0})).sort((a,b)=>b.count-a.count);

  // Dominant denomination per state
  const dominantByState:Record<string,{denomination:string;count:number;pct:number}>={};
  const byStateBreakdown:Record<string,{top:{denomination:string;count:number;pct:number}[];least:{denomination:string;count:number;pct:number}|null}>={};
  for(const st of populatedStates){
    const d=denomByState[st]||{};
    const entries=Object.entries(d).sort((a,b)=>b[1]-a[1]);
    if(entries.length){
      const top=entries[0];
      const total=stateChurchCounts[st]||1;
      dominantByState[st]={denomination:top[0],count:top[1],pct:Math.round(top[1]/total*1000)/10};
      const filtered=entries.filter(([name,count])=>name!=="Unspecified"&&count>0);
      const topTwo=filtered.slice(0,2).map(([denomination,count])=>({denomination,count,pct:Math.round(count/total*1000)/10}));
      const least=filtered.length>=2
        ? (()=>{const x=filtered[filtered.length-1];return{denomination:x[0],count:x[1],pct:Math.round(x[1]/total*1000)/10};})()
        : null;
      byStateBreakdown[st]={top:topTwo,least};
    }
  }

  // Regional patterns: denominations where state % > 2x national %
  const regionalPatterns:{denomination:string;strongStates:string[];nationalPct:number;regionalPct:number}[]=[];
  for(const d of denomNational){
    if(d.name==="Unspecified")continue;
    const natPct=d.pct;if(natPct<1)continue;
    const strong:string[]=[];let maxRegPct=0;
    for(const st of populatedStates){
      const stTotal=stateChurchCounts[st]||0;if(stTotal<20)continue;
      const stCount=(denomByState[st]||{})[d.name]||0;
      const stPct=stCount/stTotal*100;
      if(stPct>natPct*2){strong.push(st);if(stPct>maxRegPct)maxRegPct=stPct;}
    }
    if(strong.length>0&&strong.length<=15)regionalPatterns.push({denomination:d.name,strongStates:strong.slice(0,8),nationalPct:natPct,regionalPct:Math.round(maxRegPct*10)/10});
  }
  regionalPatterns.sort((a,b)=>(b.regionalPct/b.nationalPct)-(a.regionalPct/a.nationalPct));

  // Geo density
  const totalPop=populatedStates.reduce((s,st)=>s+statePopulation(st),0);
  const stateMetrics:Record<string,{churches:number;population:number;churchesPer10k:number;peoplePer:number}>={};
  const densityList:{abbrev:string;name:string;churchesPer10k:number;peoplePer:number}[]=[];
  for(const st of populatedStates){
    const pop=statePopulation(st);const cnt=stateChurchCounts[st]||0;
    const per10k=pop>0&&cnt>0?(cnt/pop)*10000:0;
    const peoplePer=pop>0&&cnt>0?Math.round(pop/cnt):0;
    stateMetrics[st]={churches:cnt,population:pop,churchesPer10k:Math.round(per10k*100)/100,peoplePer};
    if(pop>0&&cnt>0)densityList.push({abbrev:st,name:regionDisplayName(st),churchesPer10k:Math.round(per10k*100)/100,peoplePer});
  }
  densityList.sort((a,b)=>b.churchesPer10k-a.churchesPer10k);

  // Data quality state breakdown
  const dataQualityStates=populatedStates.map(st=>{
    const sr=stateReview[st]||{total:0,needsReview:0};
    return {abbrev:st,name:regionDisplayName(st),total:sr.total,needsReview:sr.needsReview,pct:sr.total>0?Math.round((sr.needsReview/sr.total)*1000)/10:0};
  }).sort((a,b)=>a.pct-b.pct);

  // Language distribution
  const langDist=Object.entries(langCounts).map(([language,count])=>({language,count})).sort((a,b)=>b.count-a.count);
  const totalBilingual=Object.values(bilingualByState).reduce((s,v)=>s+v.bilingual,0);

  // Top bilingual states
  const topBilingualStates=populatedStates
    .filter(st=>bilingualByState[st]&&bilingualByState[st].total>10)
    .map(st=>{const v=bilingualByState[st];return{abbrev:st,name:regionDisplayName(st),pct:Math.round(v.bilingual/v.total*1000)/10,count:v.bilingual};})
    .sort((a,b)=>b.pct-a.pct).slice(0,10);

  // Community stats
  const commStats=(await kv.get("community:stats"))||{totalCorrections:0,churchesImproved:[],corrections:[]};
  const commByState=communityStatsByState(commStats,populatedStates);
  const improvedTotal=Array.isArray(commStats.churchesImproved)?commStats.churchesImproved.length:0;
  const totalCorrections=typeof commStats.totalCorrections==="number"?commStats.totalCorrections:0;

  /** Per-county approved suggestion fields (state scope); full store scan, not history tail */
  let correctionsByCounty:Record<string,number>|undefined=undefined;
  if(stateScopeAbbrev){
    correctionsByCounty={};
    const byChurch=await approvedCorrectionFieldsByChurchForState(stateScopeAbbrev);
    for(const [churchUpper,n]of Object.entries(byChurch)){
      const fips=churchIdToCountyFips[churchUpper];
      if(!fips)continue;
      correctionsByCounty[fips]=(correctionsByCounty[fips]||0)+n;
    }
  }

  const topMinistries=Object.entries(ministryCounts)
    .map(([name,count])=>({name,count,pct:nWithMinistries>0?Math.round(count/nWithMinistries*1000)/10:0}))
    .sort((a,b)=>b.count-a.count)
    .slice(0,18);

  let populationRepresented=0;
  for(const st of populatedStates){
    populationRepresented+=statePopulation(st);
  }

  // State / region rankings (rolled up to countries for world scope below)
  let stateRankings=populatedStates.map(st=>{
    const sr=stateReview[st]||{total:0,needsReview:0};
    const dm=stateMetrics[st]||{churchesPer10k:0};
    const comm=commByState[st]||{totalCorrections:0};
    return{abbrev:st,name:regionDisplayName(st),churchCount:stateChurchCounts[st]||0,churchesPer10k:dm.churchesPer10k||0,pctComplete:sr.total>0?Math.round(((sr.total-sr.needsReview)/sr.total)*1000)/10:0,corrections:comm.totalCorrections};
  }).sort((a,b)=>b.churchCount-a.churchCount);

  // County-level rollups (state-scoped report only)
  const countyNameMap:Record<string,string>={};
  if(countyEntries){for(const e of countyEntries)countyNameMap[e.fips]=e.name;}
  let dominantByCounty:Record<string,{denomination:string;count:number;pct:number}>|undefined=undefined;
  let byCountyBreakdown:Record<string,{top:{denomination:string;count:number;pct:number}[];least:{denomination:string;count:number;pct:number}|null}>|undefined=undefined;
  let countyBreakdown:Array<{fips:string;name:string;total:number;needsReview:number;pct:number}>|undefined=undefined;
  let countyMetrics:Record<string,{churches:number;population:number;churchesPer10k:number;peoplePer:number}>|undefined=undefined;
  let countyRankings:Array<{abbrev:string;name:string;churchCount:number;churchesPer10k:number;pctComplete:number;corrections:number}>|undefined=undefined;
  let countyDensityList:Array<{abbrev:string;name:string;churchesPer10k:number;peoplePer:number}>|undefined=undefined;
  let topBilingualCounties:Array<{abbrev:string;name:string;pct:number;count:number}>|undefined=undefined;

  if(stateScopeAbbrev){
    dominantByCounty={};
    byCountyBreakdown={};
    for(const fips of Object.keys(denomByCounty)){
      const d=denomByCounty[fips];
      const entries=Object.entries(d).sort((a,b)=>b[1]-a[1]);
      const total=countyReview[fips]?.total||0;
      if(!entries.length||total<1)continue;
      const top=entries[0];
      dominantByCounty[fips]={denomination:top[0],count:top[1],pct:Math.round(top[1]/total*1000)/10};
      const filtered=entries.filter(([name,count])=>name!=="Unspecified"&&count>0);
      const topTwo=filtered.slice(0,2).map(([denomination,count])=>({denomination,count,pct:Math.round(count/total*1000)/10}));
      const least=filtered.length>=2
        ? (()=>{const x=filtered[filtered.length-1];return{denomination:x[0],count:x[1],pct:Math.round(x[1]/total*1000)/10};})()
        : null;
      byCountyBreakdown[fips]={top:topTwo,least};
    }

    countyBreakdown=Object.keys(countyReview).map(fips=>{
      const sr=countyReview[fips];
      return{
        fips,
        name:countyNameMap[fips]||`County ${fips}`,
        total:sr.total,
        needsReview:sr.needsReview,
        pct:sr.total>0?Math.round((sr.needsReview/sr.total)*1000)/10:0,
      };
    }).sort((a,b)=>a.pct-b.pct);

    countyMetrics={};
    const densityCounties:{abbrev:string;name:string;churchesPer10k:number;peoplePer:number}[]=[];
    for(const fips of Object.keys(countyReview)){
      const cnt=countyReview[fips].total;
      const pop=countyPopulation(fips);
      const per10k=pop>0&&cnt>0?(cnt/pop)*10000:0;
      const peoplePer=pop>0&&cnt>0?Math.round(pop/cnt):0;
      countyMetrics[fips]={churches:cnt,population:pop,churchesPer10k:Math.round(per10k*100)/100,peoplePer};
      if(pop>0&&cnt>0)densityCounties.push({abbrev:fips,name:countyNameMap[fips]||fips,churchesPer10k:Math.round(per10k*100)/100,peoplePer});
    }
    densityCounties.sort((a,b)=>b.churchesPer10k-a.churchesPer10k);
    countyDensityList=densityCounties;

    countyRankings=Object.keys(countyReview).map(fips=>{
      const sr=countyReview[fips];
      const dm=countyMetrics[fips]||{churchesPer10k:0};
      return{
        abbrev:fips,
        name:countyNameMap[fips]||fips,
        churchCount:sr.total,
        churchesPer10k:dm.churchesPer10k||0,
        pctComplete:sr.total>0?Math.round(((sr.total-sr.needsReview)/sr.total)*1000)/10:0,
        corrections:correctionsByCounty?.[fips]??0,
      };
    }).sort((a,b)=>b.churchCount-a.churchCount);

    topBilingualCounties=Object.keys(bilingualByCounty)
      .filter(f=>bilingualByCounty[f].total>5)
      .map(f=>{
        const v=bilingualByCounty[f];
        return{abbrev:f,name:countyNameMap[f]||f,pct:Math.round(v.bilingual/v.total*1000)/10,count:v.bilingual};
      })
      .sort((a,b)=>b.pct-a.pct)
      .slice(0,10);
  }

  const pctNeedsReview=totalChurches>0?Math.round(totalNeedsReview/totalChurches*1000)/10:0;
  const pct=(n:number)=>{
    if(totalChurches<=0)return 0;
    const raw=n/totalChurches*100;
    // Avoid misleading 0%/100% due to one-decimal rounding when values are non-zero but tiny.
    if(n>0&&raw<0.1)return 0.1;
    if(n<totalChurches&&raw>99.9)return 99.9;
    return Math.round(raw*10)/10;
  };

  // Parse season and year from slug
  const parts=slug.split("-");
  const season=parts[0] as "launch"|"spring"|"summer"|"fall"|"winter";
  const year=parseInt(parts[1],10);

  // World scope: roll admin-1 aggregates up to countries for rankings / breakdowns
  let outDominantByState=dominantByState;
  let outByStateBreakdown=byStateBreakdown;
  let outDataQualityStates=dataQualityStates;
  let outTopBilingualStates=topBilingualStates;
  let outDensityList=densityList;
  let outStateMetrics=stateMetrics;
  let outRegionalPatterns=regionalPatterns;
  let unitsPopulated=populatedStates.length;
  if(isWorld){
    type CcAgg={abbrev:string;name:string;churchCount:number;reviewedOk:number;total:number;corrections:number;population:number;needsReview:number;bilingual:number;denoms:Record<string,number>};
    const byCc=new Map<string,CcAgg>();
    for(const st of populatedStates){
      const cc=regionCountry(st);
      let cur=byCc.get(cc);
      if(!cur){
        cur={abbrev:cc,name:countryDisplayName(cc),churchCount:0,reviewedOk:0,total:0,corrections:0,population:0,needsReview:0,bilingual:0,denoms:{}};
        byCc.set(cc,cur);
      }
      const sr=stateReview[st]||{total:0,needsReview:0};
      cur.churchCount+=(stateChurchCounts[st]||0);
      cur.total+=sr.total;
      cur.needsReview+=sr.needsReview;
      cur.reviewedOk+=(sr.total-sr.needsReview);
      cur.corrections+=(commByState[st]?.totalCorrections||0);
      cur.population+=statePopulation(st);
      cur.bilingual+=(bilingualByState[st]?.bilingual||0);
      for(const[d,n]of Object.entries(denomByState[st]||{}))cur.denoms[d]=(cur.denoms[d]||0)+n;
    }
    const countries=[...byCc.values()].filter(c=>c.churchCount>0);
    unitsPopulated=countries.length;
    stateRankings=countries.map(c=>{
      const per10k=c.population>0&&c.churchCount>0?Math.round(c.churchCount/c.population*10000*100)/100:0;
      return{abbrev:c.abbrev,name:c.name,churchCount:c.churchCount,churchesPer10k:per10k,pctComplete:c.total>0?Math.round(c.reviewedOk/c.total*1000)/10:0,corrections:c.corrections};
    }).sort((a,b)=>b.churchCount-a.churchCount);
    outDominantByState={};
    outByStateBreakdown={};
    outStateMetrics={};
    outDensityList=[];
    for(const c of countries){
      const entries=Object.entries(c.denoms).sort((a,b)=>b[1]-a[1]);
      if(entries.length){
        const top=entries[0];
        outDominantByState[c.abbrev]={denomination:top[0],count:top[1],pct:Math.round(top[1]/c.churchCount*1000)/10};
        const filtered=entries.filter(([name,count])=>name!=="Unspecified"&&count>0);
        const topTwo=filtered.slice(0,2).map(([denomination,count])=>({denomination,count,pct:Math.round(count/c.churchCount*1000)/10}));
        const least=filtered.length>=2?(()=>{const x=filtered[filtered.length-1];return{denomination:x[0],count:x[1],pct:Math.round(x[1]/c.churchCount*1000)/10};})():null;
        outByStateBreakdown[c.abbrev]={top:topTwo,least};
      }
      const per10k=c.population>0&&c.churchCount>0?(c.churchCount/c.population)*10000:0;
      const peoplePer=c.population>0&&c.churchCount>0?Math.round(c.population/c.churchCount):0;
      outStateMetrics[c.abbrev]={churches:c.churchCount,population:c.population,churchesPer10k:Math.round(per10k*100)/100,peoplePer};
      if(c.population>0&&c.churchCount>0)outDensityList.push({abbrev:c.abbrev,name:c.name,churchesPer10k:Math.round(per10k*100)/100,peoplePer});
    }
    outDensityList.sort((a,b)=>b.churchesPer10k-a.churchesPer10k);
    outDataQualityStates=countries.map(c=>({
      abbrev:c.abbrev,name:c.name,total:c.total,needsReview:c.needsReview,
      pct:c.total>0?Math.round(c.needsReview/c.total*1000)/10:0,
    })).sort((a,b)=>a.pct-b.pct);
    outTopBilingualStates=countries
      .filter(c=>c.total>10)
      .map(c=>({abbrev:c.abbrev,name:c.name,pct:c.total>0?Math.round(c.bilingual/c.total*1000)/10:0,count:c.bilingual}))
      .sort((a,b)=>b.pct-a.pct).slice(0,10);
    // Regional patterns against country shares
    outRegionalPatterns=[];
    for(const d of denomNational){
      if(d.name==="Unspecified")continue;
      const natPct=d.pct;if(natPct<1)continue;
      const strong:string[]=[];let maxRegPct=0;
      for(const c of countries){
        if(c.churchCount<20)continue;
        const stCount=c.denoms[d.name]||0;
        const stPct=stCount/c.churchCount*100;
        if(stPct>natPct*2){strong.push(c.abbrev);if(stPct>maxRegPct)maxRegPct=stPct;}
      }
      if(strong.length>0&&strong.length<=15)outRegionalPatterns.push({denomination:d.name,strongStates:strong.slice(0,8),nationalPct:natPct,regionalPct:Math.round(maxRegPct*10)/10});
    }
    outRegionalPatterns.sort((a,b)=>(b.regionalPct/b.nationalPct)-(a.regionalPct/a.nationalPct));
  }

  const seasonLabel=seasonTitle(season,year);
  let scopeTitle:string;
  let scopeSubtitle:string;
  if(isStateScope){
    const sn=regionDisplayName(stateScopeAbbrev||"");
    scopeTitle=`${sn} ${seasonLabel}`;
    scopeSubtitle=`The State of Churches in ${sn}`;
  }else if(isWorld){
    scopeTitle=`Worldwide ${seasonLabel}`;
    scopeSubtitle="The State of Churches Worldwide";
  }else if(reportCountryCode==="US"){
    scopeTitle=seasonLabel;
    scopeSubtitle="The State of Churches in America";
  }else{
    const cn=countryDisplayName(reportCountryCode||"");
    scopeTitle=`${cn} ${seasonLabel}`;
    scopeSubtitle=`The State of Churches in ${cn}`;
  }

  const reportScopeField=isWorld?"world":isStateScope?"state":(reportCountryCode==="US"&&scope.type==="national"?"national":"country");
  const statePeerComparison=stateScopeAbbrev?buildStatePeerComparison(sc,stateScopeAbbrev):undefined;

  return{
    slug,
    scope:reportScopeField,
    countryCode:isWorld?"WORLD":(reportCountryCode||"US"),
    stateAbbrev:stateScopeAbbrev||undefined,
    stateName:stateScopeAbbrev?regionDisplayName(stateScopeAbbrev):undefined,
    title:scopeTitle,
    subtitle:scopeSubtitle,
    season,
    year,
    generatedAt:new Date().toISOString(),
    bigPicture:{
      totalChurches,
      statesPopulated:unitsPopulated,
      totalAttendanceEstimate:totalAttendance,
      populationRepresented,
      populationRepresentedMillions:Math.round(populationRepresented/1e5)/10,
    },
    community:{
      totalCorrections,
      churchesImproved:improvedTotal,
      correctionsPerThousandChurches:totalChurches>0?Math.round(totalCorrections/totalChurches*1000*100)/100:0,
    },
    dataQuality:{
      pctNeedsReview,totalNeedsReview,
      missingByField:[
        {field:"Address",count:totalMissingAddr,pct:pct(totalMissingAddr)},
        {field:"Website",count:totalChurches-nWebsite,pct:pct(totalChurches-nWebsite)},
        {field:"Service Times",count:totalMissingSvc,pct:pct(totalMissingSvc)},
        {field:"Denomination",count:totalMissingDenom,pct:pct(totalMissingDenom)},
      ],
      stateBreakdown:stateScopeAbbrev?[]:outDataQualityStates,
      ...(countyBreakdown?{countyBreakdown}:{}),
      pctWithWebsite:pct(nWebsite),
      pctWithPhone:pct(nPhone),
      pctWithContactPath:pct(nContact),
      pctWithServiceTimes:pct(nHasSvc),
      campusCount:nCampus,
      campusPct:pct(nCampus),
      pctWithMinistries:pct(nWithMinistries),
      topMinistries,
      pctVerifiedLast90Days:pct(nVerified90),
      pctVerifiedLast365Days:pct(nVerified365),
      pctWithBuildingFootprint:pct(nFootprint),
      attendanceMedian,
      attendanceP25,
      attendanceP75,
    },
    geoDensity:{
      national:{peoplePer:totalChurches>0&&totalPop>0?Math.round(totalPop/totalChurches):0,churchesPer10k:totalChurches>0&&totalPop>0?Math.round(totalChurches/totalPop*10000*100)/100:0},
      mostChurched:stateScopeAbbrev?(countyDensityList||[]).slice(0,10):outDensityList.slice(0,10),
      leastChurched:stateScopeAbbrev
        ?((countyDensityList&&countyDensityList.length?[...countyDensityList].reverse().slice(0,10):[]))
        :([...outDensityList].reverse().slice(0,10)),
      stateMetrics:stateScopeAbbrev?{}:outStateMetrics,
      ...(countyMetrics?{countyMetrics}:{}),
    },
    denominations:{
      national:denomNational,
      dominantByState:stateScopeAbbrev?{}:outDominantByState,
      byStateBreakdown:stateScopeAbbrev?{}:outByStateBreakdown,
      ...(dominantByCounty?{dominantByCounty}:{}),
      ...(byCountyBreakdown?{byCountyBreakdown}:{}),
      regionalPatterns:stateScopeAbbrev?[]:outRegionalPatterns.slice(0,8),
    },
    diversity:{
      bilingualChurches:totalBilingual,
      bilingualPct:totalChurches>0?Math.round(totalBilingual/totalChurches*1000)/10:0,
      languageDistribution:langDist,
      topBilingualStates:stateScopeAbbrev?[]:outTopBilingualStates,
      ...(topBilingualCounties?{topBilingualCounties}:{}),
    },
    spotlights:{largest:largest.slice(0,10),smallest:smallest.slice(0,10)},
    stateRankings:stateScopeAbbrev?[]:stateRankings,
    ...(countyRankings?{countyRankings}:{}),
    ...(statePeerComparison?{statePeerComparison}:{}),
  };
}

// Season helpers
const SEASON_ORDER=["launch","spring","summer","fall","winter"] as const;
const SEASON_MONTHS:{season:typeof SEASON_ORDER[number];months:number[]}[]=[
  {season:"spring",months:[3,4,5]},
  {season:"summer",months:[6,7,8]},
  {season:"fall",months:[9,10,11]},
  {season:"winter",months:[12,1,2]},
];
function currentSeasonSlug():{slug:string;season:string;year:number}{
  const now=new Date();
  const m=now.getMonth()+1,y=now.getFullYear();
  for(const{season,months}of SEASON_MONTHS){
    if(months.includes(m)){
      const yr=season==="winter"&&m<=2?y-1:y;
      return{slug:`${season}-${yr}`,season,year:yr};
    }
  }
  return{slug:`spring-${y}`,season:"spring",year:y};
}

// Ordered list of all valid report slugs (launch first, then seasonal)
function allReportSlugs():{slug:string;season:string;year:number}[]{
  const list:{slug:string;season:string;year:number}[]=[{slug:"launch-2026",season:"launch",year:2026}];
  const cur=currentSeasonSlug();
  // Generate slugs from spring-2026 up to (and including) current season
  for(let y=2026;y<=cur.year+1;y++){
    for(const s of ["spring","summer","fall","winter"] as const){
      const yr=s==="winter"?y+1:y; // winter-2026 covers Dec 2026–Feb 2027
      const sl=`${s}-${y}`;
      if(sl===cur.slug){list.push({slug:sl,season:s,year:y});return list;}
      if(y<cur.year||(y===cur.year&&SEASON_ORDER.indexOf(s)<SEASON_ORDER.indexOf(cur.season as any))){
        list.push({slug:sl,season:s,year:y});
      }
    }
  }
  return list;
}

function previousSlugFor(slug:string):string|null{
  const all=allReportSlugs();
  const idx=all.findIndex(r=>r.slug===slug);
  return idx>0?all[idx-1].slug:null;
}

function seasonTitle(season:string,year:number):string{
  const cap=season.charAt(0).toUpperCase()+season.slice(1);
  return season==="launch"?"Launch Report":`${cap} ${year} Report`;
}

/** Slug for the season that just ended; null when not a publish day (Mar/Jun/Sep/Dec 1). */
function seasonSlugToPublish(now=new Date()):string|null{
  const m=now.getUTCMonth()+1,y=now.getUTCFullYear();
  if(m===6)return`spring-${y}`;
  if(m===9)return`summer-${y}`;
  if(m===12)return`fall-${y}`;
  if(m===3)return`winter-${y-1}`;
  return null;
}

async function generateAndCacheReport(
  slug:string,
  scope:{type:"national"}|{type:"state";stateAbbrev:string},
  forceRefresh=false,
):Promise<{ok:true;report:any;cached:boolean}|{ok:false;error:string;status:number}>{
  const stateAbbrev=scope.type==="state"?scope.stateAbbrev.toUpperCase():null;
  const cacheKey=scope.type==="national"?`report:${slug}`:`report:state:v4:${stateAbbrev}:${slug}`;
  if(!forceRefresh){
    const cached=await kv.get(cacheKey);
    if(cached&&typeof cached==="object"&&cached.slug){
      return{ok:true,report:cached,cached:true};
    }
  }
  const known=allReportSlugs();
  if(!known.find(r=>r.slug===slug))return{ok:false,error:"Report not found",status:404};
  const report=scope.type==="national"
    ?await computeSeasonalReport(slug)
    :await computeSeasonalReport(slug,{type:"state",stateAbbrev:stateAbbrev||""});
  const prevSlug=previousSlugFor(slug);
  if(prevSlug){
    if(scope.type==="national"){
      const prevReport=await kv.get(`report:${prevSlug}`);
      if(prevReport&&typeof prevReport==="object"&&prevReport.slug){
        report.previousSlug=prevSlug;
        report.changes=computeChanges(report,prevReport);
      }
    }else{
      const prevKeys=[`report:state:v4:${stateAbbrev}:${prevSlug}`,`report:state:v3:${stateAbbrev}:${prevSlug}`];
      const prevVals=await kv.mget(prevKeys);
      const prevReport=prevVals.find((v:any)=>v&&typeof v==="object"&&v.slug);
      if(prevReport){
        report.previousSlug=prevSlug;
        report.changes=computeChanges(report,prevReport);
      }
    }
  }
  try{await kv.set(cacheKey,report);}catch(_){}
  return{ok:true,report,cached:false};
}

// Sum of per-state correction counts (may differ slightly from national `community.totalCorrections` if IDs don’t match a state prefix)
function sumStateCorrections(r:any):number{
  return (r.stateRankings||[]).reduce((s:number,x:any)=>s+(typeof x?.corrections==="number"?x.corrections:0),0);
}

function rankingRows(r:any):any[]{
  if(r?.scope==="state"&&Array.isArray(r.countyRankings))return r.countyRankings;
  return r.stateRankings||[];
}

function qualityBreakdownRows(r:any):any[]{
  if(r?.scope==="state"&&Array.isArray(r.dataQuality?.countyBreakdown))return r.dataQuality.countyBreakdown;
  return r.dataQuality?.stateBreakdown||[];
}

function qualityRowId(row:any):string{
  return String(row?.abbrev??row?.fips??"");
}

// Compute changes between current and previous report
function computeChanges(current:any,previous:any):any{
  const churchesAdded=Math.max(current.bigPicture.totalChurches-previous.bigPicture.totalChurches,0);
  const churchesRemoved=Math.max(previous.bigPicture.totalChurches-current.bigPicture.totalChurches,0);
  const netChurchChange=current.bigPicture.totalChurches-previous.bigPicture.totalChurches;

  // States or counties newly appearing in rankings
  const prevRankIds=new Set(rankingRows(previous).map((s:any)=>s.abbrev));
  const jurisdictionsAdded=rankingRows(current).filter((s:any)=>!prevRankIds.has(s.abbrev)).map((s:any)=>s.abbrev);

  // Data quality delta (positive = improvement)
  const dataQualityDelta=Math.round((previous.dataQuality.pctNeedsReview-current.dataQuality.pctNeedsReview)*10)/10;

  // New languages
  const prevLangs=new Set(previous.diversity.languageDistribution.map((l:any)=>l.language));
  const newLanguages=current.diversity.languageDistribution.filter((l:any)=>!prevLangs.has(l.language)).map((l:any)=>l.language);

  // Corrections since last report — prefer embedded `community` totals (same source as Big Picture) when both snapshots have them
  let correctionsThisSeason=sumStateCorrections(current)-sumStateCorrections(previous);
  if(typeof current.community?.totalCorrections==="number"&&typeof previous.community?.totalCorrections==="number"){
    correctionsThisSeason=Math.max(0,current.community.totalCorrections-previous.community.totalCorrections);
  }else{
    correctionsThisSeason=Math.max(correctionsThisSeason,0);
  }

  let churchesImprovedDelta=0;
  if(typeof current.community?.churchesImproved==="number"&&typeof previous.community?.churchesImproved==="number"){
    churchesImprovedDelta=Math.max(0,current.community.churchesImproved-previous.community.churchesImproved);
  }

  // Trending: fastest-growing states (or counties on state reports) by church count
  const prevStateMap=new Map((rankingRows(previous)).map((s:any)=>[s.abbrev,s]));
  const fastestGrowingStates=(rankingRows(current))
    .map((s:any)=>{
      const prev=prevStateMap.get(s.abbrev);
      if(!prev)return null;
      const prevCount=Number(prev.churchCount||0);
      const curCount=Number(s.churchCount||0);
      const delta=curCount-prevCount;
      if(delta<=0)return null;
      const pctChange=prevCount>0?Math.round((delta/prevCount)*1000)/10:100;
      return{
        abbrev:s.abbrev,
        name:s.name,
        churchCount:curCount,
        delta,
        pctChange,
      };
    })
    .filter((x:any)=>x)
    .sort((a:any,b:any)=>b.delta-a.delta||b.pctChange-a.pctChange)
    .slice(0,5);

  // Trending: denomination share gainers/losers vs previous report
  const prevDenomMap=new Map((previous.denominations?.national||[])
    .filter((d:any)=>d?.name&&d.name!=="Unspecified")
    .map((d:any)=>[d.name,d]));
  const curDenomMap=new Map((current.denominations?.national||[])
    .filter((d:any)=>d?.name&&d.name!=="Unspecified")
    .map((d:any)=>[d.name,d]));
  const allDenoms=new Set<string>([...prevDenomMap.keys(),...curDenomMap.keys()]);
  const denomShiftRows=[...allDenoms].map((name)=>{
    const prev=prevDenomMap.get(name);
    const cur=curDenomMap.get(name);
    const previousPct=Number(prev?.pct||0);
    const currentPct=Number(cur?.pct||0);
    const shareDelta=Math.round((currentPct-previousPct)*10)/10;
    return{name,currentPct,previousPct,shareDelta};
  }).filter((d)=>d.shareDelta!==0);
  const denominationShifts={
    gainers:[...denomShiftRows]
      .filter((d)=>d.shareDelta>0)
      .sort((a,b)=>b.shareDelta-a.shareDelta)
      .slice(0,5),
    losers:[...denomShiftRows]
      .filter((d)=>d.shareDelta<0)
      .sort((a,b)=>a.shareDelta-b.shareDelta)
      .slice(0,5),
  };

  // Trending: states or counties with biggest data-quality improvement
  const prevQualityMap=new Map((qualityBreakdownRows(previous)).map((s:any)=>[qualityRowId(s),s]));
  const dataQualityMovers=(qualityBreakdownRows(current))
    .map((s:any)=>{
      const prev=prevQualityMap.get(qualityRowId(s));
      if(!prev)return null;
      const previousPct=Number(prev.pct||0);
      const currentPct=Number(s.pct||0);
      const improvement=Math.round((previousPct-currentPct)*10)/10;
      if(improvement<=0)return null;
      return{
        abbrev:s.abbrev??s.fips,
        name:s.name,
        currentPct,
        improvement,
      };
    })
    .filter((x:any)=>x)
    .sort((a:any,b:any)=>b.improvement-a.improvement)
    .slice(0,5);

  // Auto-generate highlights
  const highlights:string[]=[];
  if(netChurchChange>0)highlights.push(`${netChurchChange.toLocaleString()} new churches added since last report.`);
  if(jurisdictionsAdded.length>0){
    const isCounty=current.scope==="state";
    const label=isCounty?"counties":"states";
    highlights.push(
      `${jurisdictionsAdded.length} new ${label} in the rankings: ${jurisdictionsAdded.slice(0,8).join(", ")}${jurisdictionsAdded.length>8?"…":""}.`
    );
  }
  if(dataQualityDelta>0)highlights.push(`Data completeness improved by ${dataQualityDelta} percentage points.`);
  if(newLanguages.length>0)highlights.push(`${newLanguages.length} new language${newLanguages.length>1?"s":""} detected: ${newLanguages.join(", ")}.`);
  if(correctionsThisSeason>0)highlights.push(`${correctionsThisSeason.toLocaleString()} community corrections submitted.`);
  if(churchesImprovedDelta>0)highlights.push(`${churchesImprovedDelta.toLocaleString()} church listings improved via community submissions.`);

  // Denomination shifts
  const prevTop=previous.denominations?.national?.[0];
  const curTop=current.denominations?.national?.[0];
  if(prevTop&&curTop&&prevTop.name!==curTop.name){
    highlights.push(`${curTop.name} overtook ${prevTop.name} as the most common denomination.`);
  }

  return{
    churchesAdded,
    churchesRemoved,
    netChurchChange,
    statesAdded:jurisdictionsAdded,
    dataQualityDelta,
    newLanguages,
    correctionsThisSeason,
    churchesImprovedDelta,
    highlights,
    fastestGrowingStates,
    denominationShifts,
    dataQualityMovers,
  };
}

// ── GET /reports — list cached reports (?country=US|CA|WORLD, default US) ──
app.get(`${P}/reports`,async(c)=>{
  try{
    const country=((c.req.query("country")||"US")+"").toUpperCase();
    if(country!=="US"&&!isReportCountryCode(country))return c.json([]);
    const slugs=allReportSlugs();
    const list:any[]=[];
    const keys=slugs.map(s=>countryReportCacheKey(country,s.slug));
    // US also accepts report:US:{slug} as an alternate write key
    const usAltKeys=country==="US"?slugs.map(s=>`report:US:${s.slug}`):[];
    const vals=await kv.mget(country==="US"?[...keys,...usAltKeys]:keys);
    for(let i=0;i<slugs.length;i++){
      const{slug,season,year}=slugs[i];
      const cached=vals[i]||(country==="US"?vals[i+slugs.length]:null);
      if(cached&&typeof cached==="object"&&cached.slug){
        list.push({
          slug,
          title:cached.title||(country==="US"?seasonTitle(season,year):`${countryDisplayName(country)} ${seasonTitle(season,year)}`),
          season,year,generatedAt:cached.generatedAt,
          totalChurches:cached.bigPicture?.totalChurches||0,
          countryCode:country,
        });
      }
    }
    return c.json(list);
  }catch(e){return c.json([]);}
});

app.get(`${P}/reports/state/:stateAbbrev`,async(c)=>{
  try{
    const stateAbbrev=(c.req.param("stateAbbrev")||"").toUpperCase();
    if(!/^[A-Z]{2}$/.test(stateAbbrev))return c.json([],200);
    const slugs=allReportSlugs();
    const list:any[]=[];
    // Batch all version keys for all slugs in one mget to avoid sequential reads
    const allKeys:string[]=[];
    for(const{slug}of slugs){allKeys.push(`report:state:v4:${stateAbbrev}:${slug}`,`report:state:v3:${stateAbbrev}:${slug}`,`report:state:v2:${stateAbbrev}:${slug}`,`report:state:${stateAbbrev}:${slug}`);}
    const allVals=await kv.mget(allKeys);
    for(let i=0;i<slugs.length;i++){
      const{slug,season,year}=slugs[i];
      const base=i*4;
      const cached=allVals.slice(base,base+4).find((v:any)=>v&&typeof v==="object"&&v.slug);
      if(cached){
        list.push({slug,title:cached.title||`${regionDisplayName(stateAbbrev)} ${seasonTitle(season,year)}`,season,year,generatedAt:cached.generatedAt,totalChurches:cached.bigPicture?.totalChurches||0,countryCode:"US"});
      }
    }
    return c.json(list);
  }catch(_e){return c.json([]);}
});

// US state reports (must stay before /report/:country/:slug so "state" is not a country)
app.get(`${P}/report/state/:stateAbbrev/:slug`,async(c)=>{
  try{
    const stateAbbrev=(c.req.param("stateAbbrev")||"").toUpperCase();
    const slug=c.req.param("slug");
    if(!isValidRegion(stateAbbrev))return c.json({error:"Invalid state"},400);
    if(!slug||!/^[a-z]+-\d{4}$/.test(slug))return c.json({error:"Invalid report slug"},400);
    const forceRefresh=(c.req.query("refresh")==="true"||c.req.query("fresh")==="true");
    const result=await generateAndCacheReport(slug,{type:"state",stateAbbrev},forceRefresh);
    if(!result.ok)return c.json({error:result.error},result.status);
    return c.json(result.report);
  }catch(e){return serverError(c,e);}
});

// Country / WORLD reports — /report/CA/spring-2026, /report/WORLD/spring-2026
app.get(`${P}/report/:country/:slug`,async(c)=>{
  try{
    const country=(c.req.param("country")||"").toUpperCase();
    const slug=c.req.param("slug");
    if(!isReportCountryCode(country))return c.json({error:"Invalid country"},400);
    if(!slug||!/^[a-z]+-\d{4}$/.test(slug))return c.json({error:"Invalid report slug"},400);
    // US national keeps the legacy single-segment URL; redirect clients that hit /report/US/:slug
    if(country==="US"){
      // Serve same payload as /report/:slug
    }
    const forceRefresh=(c.req.query("refresh")==="true"||c.req.query("fresh")==="true");
    const cacheKey=countryReportCacheKey(country,slug);
    if(!forceRefresh){
      const cached=await kv.get(cacheKey);
      if(cached&&typeof cached==="object"&&cached.slug)return c.json(cached);
      if(country==="US"){
        const alt=await kv.get(`report:US:${slug}`);
        if(alt&&typeof alt==="object"&&alt.slug)return c.json(alt);
      }
    }
    const known=allReportSlugs();
    if(!known.find(r=>r.slug===slug))return c.json({error:"Report not found"},404);
    const computeScope:ReportComputeScope=country==="WORLD"
      ?{type:"world"}
      :country==="US"
        ?{type:"national"}
        :{type:"country",countryCode:country};
    const report=await computeSeasonalReport(slug,computeScope);
    const prevSlug=previousSlugFor(slug);
    if(prevSlug){
      const prevKeys=[countryReportCacheKey(country,prevSlug)];
      if(country==="US")prevKeys.push(`report:US:${prevSlug}`);
      const prevVals=await kv.mget(prevKeys);
      const prevReport=prevVals.find((v:any)=>v&&typeof v==="object"&&v.slug);
      if(prevReport){
        report.previousSlug=prevSlug;
        report.changes=computeChanges(report,prevReport);
      }
    }
    try{
      await kv.set(cacheKey,report);
      if(country==="US")await kv.set(`report:US:${slug}`,report);
    }catch(_){}
    return c.json(report);
  }catch(e){return serverError(c,e);}
});

// Legacy US national — /report/launch-2026
app.get(`${P}/report/:slug`,async(c)=>{
  try{
    const slug=c.req.param("slug");
    if(!slug||!/^[a-z]+-\d{4}$/.test(slug))return c.json({error:"Invalid report slug"},400);
    const forceRefresh=(c.req.query("refresh")==="true"||c.req.query("fresh")==="true");
    const cacheKey=`report:${slug}`;
    if(!forceRefresh){
      const cached=await kv.get(cacheKey);
      if(cached&&typeof cached==="object"&&cached.slug)return c.json(cached);
    }
    const known=allReportSlugs();
    if(!known.find(r=>r.slug===slug))return c.json({error:"Report not found"},404);
    const report=await computeSeasonalReport(slug,{type:"national"});
    const prevSlug=previousSlugFor(slug);
    if(prevSlug){
      const prevReport=await kv.get(`report:${prevSlug}`);
      if(prevReport&&typeof prevReport==="object"&&prevReport.slug){
        report.previousSlug=prevSlug;
        report.changes=computeChanges(report,prevReport);
      }
    }
    try{
      await kv.set(cacheKey,report);
      await kv.set(`report:US:${slug}`,report);
    }catch(_){}
    return c.json(report);
  }catch(e){return serverError(c,e);}
});

// Cron / manual: generate one national or state seasonal report snapshot (GitHub Actions loops states).
app.post(`${P}/internal/reports/generate`,async(c)=>{
  try{
    const secret=env("REPORTS_CRON_SECRET")||env("TWITTER_WEBHOOK_SECRET")||"";
    const body=await c.req.json().catch(()=>({}));
    if(!secret||body?.secret!==secret)return c.json({error:"Unauthorized"},401);
    const force=body.force===true;
    const slugParam=(body.slug||"").toString().trim();
    const slug=slugParam||seasonSlugToPublish(new Date());
    if(!slug||!/^[a-z]+-\d{4}$/.test(slug)){
      return c.json({skipped:true,reason:"No slug and not a scheduled publish day (Mar/Jun/Sep/Dec)"},200);
    }
    const national=body.national===true;
    const stateRaw=(body.state||"").toString().trim().toUpperCase();
    if(!national&&!stateRaw)return c.json({error:"Specify national:true and/or state:XX"},400);
    const out:{slug:string;results:any[]}={slug,results:[]};
    if(national){
      const r=await generateAndCacheReport(slug,{type:"national"},force);
      if(!r.ok)return c.json({error:r.error},r.status);
      out.results.push({scope:"national",cached:r.cached,generatedAt:r.report?.generatedAt});
    }
    if(stateRaw){
      if(!/^[A-Z]{2}$/.test(stateRaw))return c.json({error:"Invalid state"},400);
      const r=await generateAndCacheReport(slug,{type:"state",stateAbbrev:stateRaw},force);
      if(!r.ok)return c.json({error:r.error},r.status);
      out.results.push({scope:stateRaw,cached:r.cached,generatedAt:r.report?.generatedAt});
    }
    return c.json(out);
  }catch(e){return serverError(c,e);}
});

// ── Static files on Cloudflare R2 ──
// The two hottest public reads (GET /churches/states and GET /churches/:state) are also
// published as files on R2 behind Cloudflare's CDN, so page loads don't hit Postgres.
// Every KV write is mapped to the files it feeds (see kv.ts) and those files are rebuilt
// in the background. A daily full republish (POST /admin/publish-static) catches anything
// the mapping can't see, such as home-campus summaries that read other regions.
const STATIC_CACHE_CONTROL="public, max-age=60, stale-while-revalidate=600";
const _publishPending=new Set<string>(); // "states" | "region:{REGION}"
let _publishDrain:Promise<void>|null=null;

function publishTargetsForKey(key:string,kind:"set"|"del"):string[]{
  const region=(r:string|null)=>{if(!r)return[];const u=r.toUpperCase();return[`region:${u==="DC"?"MD":u}`];};
  if(key==="churches:meta")return["states"];
  // Whole-region church lists: churches:{CC}:{REGION} and legacy churches:{REGION}.
  // Lowercase segments (sidx, meta, review-stats) don't match.
  const m=key.match(/^churches:(?:[A-Z]{2}:)?([A-Z][A-Z0-9]+)$/);
  if(m)return region(m[1]);
  if(key.startsWith("suggestions:"))return region(regionFromChurchId(key.slice("suggestions:".length)));
  if(key.startsWith("enrichment:google:"))return region(regionFromChurchId(key.slice("enrichment:google:".length)));
  if(key.startsWith("church-claim:"))return region(regionFromChurchId(key.slice("church-claim:".length)));
  // Calibration is written by the region build itself on a cache miss; only a delete means it changed.
  if(kind==="del"&&key.startsWith("calibration:"))return region(key.slice("calibration:".length));
  return[];
}

kv.onKvWrite((keys,kind)=>{
  // Tell Lookup's sync which regions changed. The stamp's own key doesn't match, so this can't loop.
  for(const k of keys){
    const m=k.match(/^churches:(?:([A-Z]{2}):)?([A-Z][A-Z0-9]+)$/);
    if(m)waitUntil(kv.set(`${LOOKUP_DIRTY_PREFIX}${m[2]}`,{cc:m[1]??regionCountry(m[2]),abbrev:m[2],at:Date.now()}).catch((e:unknown)=>console.error(`lookup dirty stamp ${m[2]} failed:`,e)));
    // A claim changes the exported claimed flag, so Lookup re-syncs that region too.
    const claimRegion=k.startsWith("church-claim:")?regionFromChurchId(k.slice("church-claim:".length)):null;
    if(claimRegion)waitUntil(kv.set(`${LOOKUP_DIRTY_PREFIX}${claimRegion}`,{cc:regionCountry(claimRegion),abbrev:claimRegion,at:Date.now()}).catch(()=>{}));
  }
  if(!r2Enabled())return;
  for(const k of keys)for(const t of publishTargetsForKey(k,kind))schedulePublish(t);
});

function schedulePublish(target:string){
  if(hasPublicationQueue()){
    if(!_publishDrain){
      _publishDrain=new Promise(r=>setTimeout(r,2000)).then(()=>dispatchPublications()).then(()=>{}).catch(e=>console.error("publication_dispatch_failed",e instanceof Error?e.message:"unknown")).finally(()=>{_publishDrain=null;});
      waitUntil(_publishDrain);
    }
    return;
  }
  _publishPending.add(target);
  if(_publishDrain)return;
  _publishDrain=drainPublishQueue().finally(()=>{
    _publishDrain=null;
    // A target queued between the loop ending and this callback would otherwise wait for the next write.
    if(_publishPending.size){const[t]=_publishPending;_publishPending.delete(t);schedulePublish(t);}
  });
  waitUntil(_publishDrain);
}

async function drainPublishQueue(){
  // Let a burst of writes (e.g. setChurches + writeIdx + meta) settle into one rebuild per file.
  await new Promise(r=>setTimeout(r,1500));
  while(_publishPending.size){
    const[t]=_publishPending;_publishPending.delete(t);
    try{await publishTarget(t);}catch(e){console.error(`publish ${t} failed:`,e);}
  }
}

export async function publishTarget(target:string){
  if(target==="states"){
    await r2PutJson("states.json",await buildStatesPayload(false),STATIC_CACHE_CONTROL);
    return;
  }
  const st=target.slice("region:".length);
  const churches=await getChurches(st);
  if(Array.isArray(churches))await writeIdx(st,churches,true);
  if(usesD1())await refreshReviewIndex(st,Array.isArray(churches)?churches:[]);
  const body=await buildRegionPayload(st);
  if(!body)return;
  await r2PutJson(`churches/${st}.json`,body,STATIC_CACHE_CONTROL);
}

export async function enqueueFullPublication():Promise<number>{
  const meta=await getMeta(false);
  const targets=["states",...[...new Set(listPopulated(meta?.stateCounts||{}).map(p=>p.abbrev==="DC"?"MD":p.abbrev))].sort().map(r=>`region:${r}`)];
  await requestPublications(targets);
  return targets.length;
}
app.get(`${P}/moderate/operations`,async(c)=>{
  if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
  return c.json({publication:await publicationHealth(),queueConfigured:hasPublicationQueue()});
});
app.post(`${P}/moderate/operations/retry`,async(c)=>{
  if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
  const{target}=await c.req.json();
  if(!validPublicationTarget(target))return c.json({error:"Invalid target"},400);
  await requestPublications([target]);await releasePublication(target);
  await dispatchPublications();return c.json({queued:true,target});
});

// Full republish, a few regions per call (each region build reads its whole list from Postgres).
// Loop with ?offset=<next> until next is null. See scripts/publish-static.mjs.
app.post(`${P}/admin/publish-static`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    if(!r2Enabled())return c.json({error:"R2 is not configured (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET)"},400);
    const offset=Math.max(0,parseInt(c.req.query("offset")||"0",10)||0);
    const limit=Math.min(10,Math.max(1,parseInt(c.req.query("limit")||"3",10)||3));
    const meta=await getMeta(false);
    const regions=[...new Set(listPopulated(meta?.stateCounts||{}).map(p=>p.abbrev==="DC"?"MD":p.abbrev))].sort();
    const published:string[]=[];const failed:{target:string;error:string}[]=[];
    const queued:string[]=[];
    const targets=[...(offset===0?["states"]:[]),...regions.slice(offset,offset+limit).map(r=>`region:${r}`)];
    const direct=c.req.query("direct")==="1";
    if(direct&&!env("MAINTENANCE_READONLY"))return c.json({error:"Direct publication is only available during maintenance."},400);
    if(hasPublicationQueue()&&!direct){
      await requestPublications(targets);queued.push(...targets);await dispatchPublications();
    }else{
      for(const t of targets){try{await publishTarget(t);published.push(t);}catch(e){failed.push({target:t,error:String(e)});}}
    }
    const next=offset+limit<regions.length?offset+limit:null;
    return c.json({published,queued,failed,next,total:regions.length});
  }catch(e){return serverError(c,e);}
});

// ── Lookup (lookup.heresmychurch.com): moderated export, and writes under the site's review rules ──
const LOOKUP_DIRTY_PREFIX="lookup:dirty:";
/** What Lookup may read. An allowlist, so private fields added to church rows later can't leak. */
const LOOKUP_EXPORT_FIELDS=["id","shortId","name","address","city","state","postcode","lat","lng","denomination","website","serviceTimes","languages","ministries","pastorName","phone","email","lastVerified","listingStatus","relocatedFrom","relocatedTo","homeCampusId","claimed"] as const;
/** Name, website, address and the reports wait for a moderator (SENSITIVE_FIELDS). Email and pastorName
 *  also wait when they come from Lookup (LOOKUP_MODERATED_FIELDS), since a host form can hold personal details. */
const LOOKUP_CONTRIBUTABLE_FIELDS=new Set(["name","serviceTimes","denomination","languages","ministries","website","address","phone","email","pastorName","reportClosed","reportDuplicate","reportRelocated"]);
const LOOKUP_CLIENT_RE=/^[a-z0-9][a-z0-9-]{1,39}$/;
const LOOKUP_IP_HASH_RE=/^[a-f0-9]{16,64}$/;
const LOOKUP_SUGGESTION_RATE_LIMIT=30;     // per person per hour, across tools
/** Vote identity for a person using Lookup, the same across every tool so one person is one vote. */
const lookupVoterKey=(ipHash:string)=>`lookup:${ipHash}`;
/** One church in Lookup's export shape: LOOKUP_EXPORT_FIELDS plus country. */
function lookupExportChurch(ch:any,cc:string):Record<string,unknown>{
  const out:Record<string,unknown>={country:cc};
  for(const f of LOOKUP_EXPORT_FIELDS){if(ch[f]!==undefined&&ch[f]!==null&&ch[f]!=="")out[f]=ch[f];}
  return out;
}
/** A stored church by id (uncached, stored rows only), with its region's short ids filled in. */
async function lookupStoredChurch(churchId:string):Promise<{church:any;st:string;cc:string}|null>{
  const st=regionFromChurchId(churchId);
  if(!st||!isValidRegion(st))return null;
  const cc=regionCountry(st);
  const stored=await getChurches(st,cc);
  if(!Array.isArray(stored))return null;
  const ch=addShortIdsUnique(stored,st).find((x:any)=>x.id===churchId);
  return ch?{church:ch,st,cc}:null;
}

/** Null when the caller may proceed, else the error response. Unset secret fails closed. */
function lookupAuthError(c:any):Response|null{
  const expected=env("LOOKUP_INTERNAL_KEY")||"";
  if(!expected)return c.json({error:"Lookup not configured"},503);
  if(c.req.header("x-lookup-key")!==expected)return c.json({error:"Unauthorized"},401);
  return null;
}
/** Shared body checks for writes. The Worker hashes the IP, so raw IPs never reach this API or get stored. */
function lookupActor(body:any):{client:string;ipHash:string;churchId:string}|null{
  const{client,ipHash,churchId}=body||{};
  if(typeof client!=="string"||!LOOKUP_CLIENT_RE.test(client))return null;
  if(typeof ipHash!=="string"||!LOOKUP_IP_HASH_RE.test(ipHash))return null;
  if(typeof churchId!=="string"||!churchId)return null;
  return{client,ipHash,churchId};
}

app.get(`${P}/internal/lookup/regions`,async(c)=>{
  try{
    const denied=lookupAuthError(c);if(denied)return denied;
    const meta=await getMeta();
    const stamps=await kv.getByPrefix(LOOKUP_DIRTY_PREFIX);
    const dirty=new Map<string,number>();
    for(const s of Array.isArray(stamps)?stamps:[]){if(s?.abbrev&&typeof s.at==="number")dirty.set(s.abbrev,s.at);}
    const counts=meta?.stateCounts||{};
    const regions=listPopulated(counts).map(({cc,abbrev})=>({cc,abbrev,dirtyAt:dirty.get(abbrev)??null}));
    return c.json({regions});
  }catch(e){return serverError(c,e);}
});

// Stored rows only: no correction overlay, Google data or calibration, so unmoderated values can't reach Lookup.
app.get(`${P}/internal/lookup/region/:cc/:abbrev`,async(c)=>{
  try{
    const denied=lookupAuthError(c);if(denied)return denied;
    const cc=c.req.param("cc").toUpperCase(),abbrev=c.req.param("abbrev").toUpperCase();
    if(!isValidRegion(abbrev)||regionCountry(abbrev)!==cc)return c.json({error:"Unknown region"},404);
    const stored=await getChurches(abbrev,cc);
    const rows=Array.isArray(stored)?await decorateClaims(addShortIdsUnique(stored,abbrev)):[];
    const churches=rows.map((ch:any)=>lookupExportChurch(ch,cc));
    return c.json({cc,abbrev,count:churches.length,churches});
  }catch(e){return serverError(c,e);}
});

// One church, same shape and source as the region export, for refreshing a row after a write.
app.get(`${P}/internal/lookup/church/:id`,async(c)=>{
  try{
    const denied=lookupAuthError(c);if(denied)return denied;
    const id=c.req.param("id");
    const st=regionFromChurchId(id);
    if(!st||!isValidRegion(st))return c.json({error:"Invalid church ID"},400);
    const found=await lookupStoredChurch(id);
    if(!found)return c.json({error:"Church not found"},404);
    const claim=await claimState(found.church);
    return c.json({church:lookupExportChurch(claim.claimed?{...found.church,claimed:true}:found.church,found.cc)});
  }catch(e){return serverError(c,e);}
});

/** 409 body for listings that moved: edits belong on the new listing, and a moderator re-verifies the old one. */
function lookupMovedConflict(ch:any):{error:string;relocatedTo?:string;listingStatus?:string}|null{
  if(!ch?.relocatedTo&&ch?.listingStatus!=="pending_reverify")return null;
  return{error:"This listing moved or is waiting to be re-verified",...(ch.relocatedTo?{relocatedTo:ch.relocatedTo}:{}),...(ch.listingStatus?{listingStatus:ch.listingStatus}:{})};
}

app.post(`${P}/internal/lookup/suggestions`,async(c)=>{
  try{
    const denied=lookupAuthError(c);if(denied)return denied;
    const body=await c.req.json();
    const actor=lookupActor(body);
    if(!actor)return c.json({error:"client, ipHash and churchId are required"},400);
    const{field,value}=body;
    if(typeof field!=="string"||!LOOKUP_CONTRIBUTABLE_FIELDS.has(field))return c.json({error:"Field can't be contributed through Lookup"},400);
    const st=regionFromChurchId(actor.churchId);
    if(!st||!isValidRegion(st))return c.json({error:"Invalid church ID"},400);
    const found=await lookupStoredChurch(actor.churchId);
    if(!found)return c.json({error:"Church not found"},404);
    const moved=lookupMovedConflict(found.church);
    if(moved)return c.json(moved,409);
    // Validate before counting against the person's limit, so a typo doesn't use up their hour.
    const prepared=prepareSuggestion(actor.churchId,field,value);
    if(!prepared.ok)return c.json({error:prepared.error},prepared.status as any);
    if(!(await ipRateLimit("lookup-suggestion",actor.ipHash,LOOKUP_SUGGESTION_RATE_LIMIT,SUGGESTION_WINDOW_MS)))return c.json({error:"Too many suggestions. Please try again later."},429);
    const result=await submitSuggestionCore({churchId:actor.churchId,field,value,actorKey:lookupVoterKey(actor.ipHash),auditSource:`lookup:${actor.client}`});
    if(!result.ok)return c.json({error:result.error},result.status as any);
    const out:Record<string,unknown>={success:true,field:result.field,applied:!!result.applied,needsModeration:!!result.needsModeration};
    if(result.reviewBy)out.reviewBy=result.reviewBy;
    if(result.applied){const fresh=await lookupStoredChurch(actor.churchId);if(fresh)out.church=lookupExportChurch(fresh.church,fresh.cc);}
    return c.json(out);
  }catch(e){return serverError(c,e);}
});

app.post(`${P}/internal/lookup/confirm`,async(c)=>{
  try{
    const denied=lookupAuthError(c);if(denied)return denied;
    const actor=lookupActor(await c.req.json());
    if(!actor)return c.json({error:"client, ipHash and churchId are required"},400);
    const st=regionFromChurchId(actor.churchId);
    if(!st||!isValidRegion(st))return c.json({error:"Invalid church ID"},400);
    if(!(await lookupStoredChurch(actor.churchId)))return c.json({error:"Church not found"},404);
    if(!(await ipRateLimit("lookup-confirm",actor.ipHash,CONFIRM_RATE_LIMIT,CONFIRM_WINDOW_MS)))return c.json({error:"Too many confirmations. Please try again later."},429);
    const result=await confirmChurchCore({churchId:actor.churchId,actorKey:lookupVoterKey(actor.ipHash),auditSource:`lookup:${actor.client}`});
    if(!result.ok)return c.json({error:result.error},result.status as any);
    const fresh=await lookupStoredChurch(actor.churchId);
    return c.json({...result,lastVerified:fresh?.church?.lastVerified??null});
  }catch(e){return serverError(c,e);}
});

const LOOKUP_ADD_FIELDS=["name","address","city","postcode","phone","website","denomination","serviceTimes","languages","ministries"] as const;
/** Lists may arrive as arrays or comma-separated text. */
const lookupList=(v:unknown)=>typeof v==="string"?v.split(",").map((x)=>x.trim()).filter(Boolean):v;

// Add a church from Lookup. Same rules as the site's add form: a near-duplicate check first (resend with
// confirmAdd:true to add anyway), then it goes live. Coordinates come from geocoding here, never the caller.
// No email or pastorName: those only reach a listing through a moderator when they come from Lookup.
app.post(`${P}/internal/lookup/churches`,async(c)=>{
  try{
    const denied=lookupAuthError(c);if(denied)return denied;
    const body=await c.req.json();
    const{client,ipHash,church,confirmAdd}=body||{};
    if(typeof client!=="string"||!LOOKUP_CLIENT_RE.test(client)||typeof ipHash!=="string"||!LOOKUP_IP_HASH_RE.test(ipHash))return c.json({error:"client and ipHash are required"},400);
    if(!church||typeof church!=="object")return c.json({error:"church is required"},400);
    const region=String(church.region??church.state??"").trim().toUpperCase();
    if(!region||!isValidRegion(region)||!gS(region))return c.json({error:"Invalid region"},400);
    const cc=regionCountry(region);
    if(church.country!=null&&String(church.country).trim().toUpperCase()!==cc)return c.json({error:`Region ${region} is not in ${String(church.country).toUpperCase()}`},400);
    const name=typeof church.name==="string"?church.name.trim():"";
    if(name.length<2)return c.json({error:"Name required"},400);
    const address=typeof church.address==="string"?church.address.trim():"";
    const city=typeof church.city==="string"?church.city.trim():"";
    if(!address||!city)return c.json({error:"Street address and city are required"},400);
    const input:Record<string,unknown>={};
    for(const f of LOOKUP_ADD_FIELDS)if(church[f]!=null)input[f]=church[f];
    input.languages=lookupList(church.languages);input.ministries=lookupList(church.ministries);
    const geo=await geocodeAddress(address,city,region);
    if(!geo||!coordsInRegion(geo.lat,geo.lng,region))return c.json({error:"Couldn't find that address on the map"},422);
    const r=await addChurchCore({...input,name,address,city,state:region,lat:geo.lat,lng:geo.lng,confirmAdd:!!confirmAdd} as AddChurchInput,{actorKey:lookupVoterKey(ipHash),auditSource:`lookup:${client}`});
    switch(r.kind){
      case "error":return c.json({error:r.error},r.status as any);
      case "similar":return c.json({needsConfirmation:true,similar:r.similar});
      case "pendingDup":
      case "mainDup":{
        const id=r.kind==="mainDup"?r.existingChurch.id:r.church.id;
        const existing=await lookupStoredChurch(id);
        return c.json({success:true,isDuplicate:true,church:existing?lookupExportChurch(existing.church,existing.cc):{id,country:cc}});
      }
      case "added":return c.json({success:true,church:lookupExportChurch(r.mainChurch,cc)});
    }
  }catch(e){return serverError(c,e);}
});

// Fill blanks from a staged OSM walk (scripts/populate-region.mjs --dry-run), without populate-finalize's
// replace: never adds or removes churches, never overwrites a value, never touches serviceTimes
// (opening_hours can be office hours). Previews unless ?apply=true.
const POPULATE_FILL_FIELDS=["phone","postcode","website","address","city"] as const;
app.post(`${P}/churches/populate-fill/:state`,async(c)=>{
  try{
    if(!checkAdmin(c))return c.json({error:"Unauthorized"},401);
    const st=c.req.param("state").toUpperCase();
    if(!gS(st))return c.json({error:`Unknown state: ${st}`},400);
    const staged=await kv.get(STAGE(st));
    if(!Array.isArray(staged)||!staged.length)return c.json({error:`No staged churches for ${st}. Run populate-region --dry-run first.`},400);
    const churches=await getChurches(st);
    if(!Array.isArray(churches)||!churches.length)return c.json({error:`No churches stored for ${st}`},400);
    const stagedById=new Map<string,any>();for(const x of staged)if(x?.id)stagedById.set(x.id,x);
    const filled:Record<string,number>={};let churchesChanged=0,matched=0;
    for(const ch of churches){
      const src=stagedById.get(ch.id);if(!src)continue;
      matched++;let changed=false;
      for(const f of POPULATE_FILL_FIELDS){
        const incoming=typeof src[f]==="string"?src[f].trim():"";
        const current=typeof ch[f]==="string"?ch[f].trim():ch[f];
        if(!incoming||current)continue;
        ch[f]=incoming;filled[f]=(filled[f]||0)+1;changed=true;
      }
      if(changed)churchesChanged++;
    }
    const apply=c.req.query("apply")==="true";
    if(apply&&churchesChanged){
      const withShort=addShortIdsUnique(churches,st);
      await setChurches(st,withShort,undefined,churches);await writeIdx(st,withShort);await invalidateReviewStatsCache();
      void recordChurchAudit({state:st,action:"state_populated",new_value:{filled,churchesChanged},source:"populate_fill",actor_type:"system"});
    }
    if(apply)await kv.del(STAGE(st));
    return c.json({state:st,applied:apply,stored:churches.length,staged:staged.length,matched,churchesChanged,filled});
  }catch(e){console.log(`populate-fill error:${e}`);return serverError(c,e);}
});

registerMigrateRoutes(app,P,checkAdmin);

export default app;
