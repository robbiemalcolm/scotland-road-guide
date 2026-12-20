// Records every story in index.html as an MP3 in audio/, using ElevenLabs.
// Run by .github/workflows/narrate.yml. Needs ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID.
// Clips whose text has not changed since the last run are skipped, so re-runs cost nothing extra.
import fs from "node:fs";
import crypto from "node:crypto";
import vm from "node:vm";

const apiKey = (process.env.ELEVENLABS_API_KEY || "").trim();
const voice = (process.env.ELEVENLABS_VOICE_ID || "").trim();
const model = (process.env.ELEVENLABS_MODEL || "eleven_multilingual_v2").trim();
if (!apiKey || !voice) {
  const missing = [!apiKey && "ELEVENLABS_API_KEY", !voice && "ELEVENLABS_VOICE_ID"].filter(Boolean).join(" and ");
  console.error(`Not set: ${missing}. Add as a repository secret under Settings > Secrets and variables > Actions > Secrets tab > Repository secrets, with exactly that name.`);
  process.exit(1);
}

const html = fs.readFileSync("index.html", "utf8");
const data = html.match(/<script id="data">([\s\S]*?)<\/script>/)[1];
const box = {};
vm.createContext(box);
vm.runInContext(data + ";this.STOPS=STOPS;this.WELCOME=WELCOME;this.LEADS=LEADS;this.INTERLUDES=INTERLUDES;this.SAY=SAY;this.NAMECHECK=NAMECHECK;", box);

const wanted = [{ id: "welcome", text: box.WELCOME.text.join("\n\n") }];
for (const [k, text] of Object.entries(box.LEADS)) wanted.push({ id: "lead_" + k, text });
for (const s of box.STOPS) {
  wanted.push({ id: s.id, text: s.text.join("\n\n") });
  (s.callbacks || []).forEach((c, i) => wanted.push({ id: `cb_${s.id}_${i}`, text: c.text }));
}

for (const i of box.INTERLUDES) wanted.push({ id: i.id, text: i.text.join("\n\n") });

// A numbered list of candidate respellings, so the owner can listen and say which numbers sound right.
wanted.push({ id: "namecheck", text: box.NAMECHECK.map((p, i) => `${i + 1}. ${p[1]}.`).join("\n") });

// Swap in the spoken spelling of place names. Longer names first, so one name inside another is not half-replaced.
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const say = [...box.SAY].sort((a, b) => b[0].length - a[0].length);
for (const c of wanted) if (c.id !== "namecheck") for (const [shown, spoken] of say) c.text = c.text.replace(new RegExp(`\\b${esc(shown)}\\b`, "g"), spoken);

// "only: <clip id>" on the first line of narration/trigger.txt records just that clip and leaves the rest alone.
const only = (process.env.ONLY || "").trim();
if (only) { const keep = wanted.filter(c => c.id === only); wanted.length = 0; wanted.push(...keep); console.log(`Recording only: ${only}`); }

fs.mkdirSync("audio", { recursive: true });
const manifestPath = "audio/manifest.json";
let manifest = { clips: {} };
try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch {}
manifest.clips ||= {};
const save = () => fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 1) + "\n");

let formats = ["mp3_44100_64", "mp3_44100_128"];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function record(text) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=${formats[0]}`, {
      method: "POST",
      headers: { "xi-api-key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ text, model_id: model }),
    });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    const body = (await res.text()).slice(0, 600);
    if ((res.status === 400 || res.status === 422) && /output_format/i.test(body) && formats.length > 1) { formats.shift(); continue; }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await sleep(4000 * attempt); continue; }
    throw new Error(`ElevenLabs answered ${res.status}: ${body}`);
  }
}

let made = 0, kept = 0, chars = 0;
try {
  for (const c of wanted) {
    const hash = crypto.createHash("sha1").update([voice, model, c.text].join("\n")).digest("hex").slice(0, 10);
    const file = `audio/${c.id}.mp3`;
    if (manifest.clips[c.id] === hash && fs.existsSync(file)) { kept++; continue; }
    const mp3 = await record(c.text);
    fs.writeFileSync(file, mp3);
    manifest.clips[c.id] = hash;
    save();
    made++; chars += c.text.length;
    console.log(`recorded ${c.id} (${c.text.length} characters, ${Math.round(mp3.length / 1024)} KB)`);
  }
} catch (err) {
  save();
  console.error(String(err.message || err));
  console.error(`Stopped after ${made} new recordings. Fix the problem and run again; finished clips are kept.`);
  process.exit(1);
}
// Drop clips that no longer belong to any story.
const ids = new Set(wanted.map(c => c.id));
if (!only) for (const id of Object.keys(manifest.clips)) if (!ids.has(id)) { delete manifest.clips[id]; fs.rmSync(`audio/${id}.mp3`, { force: true }); }
save();
console.log(`Done. ${made} recorded (${chars} characters), ${kept} unchanged, ${wanted.length} clips in total.`);
