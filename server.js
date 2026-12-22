// ======================================================================
//  AI DUNGEON MASTER - D&D campaign assistant
// ======================================================================
//  Model: your own Qwen model on RunPod (KoboldCpp, OpenAI-style API),
//  reached through the private SSH tunnel at http://127.0.0.1:5001/v1.
//  Nothing goes to OpenAI or any other cloud AI.
//
//  Memory (the OFF AXIS 3-tier design):
//   Tier 1 SHORT-TERM  : the last SHORT_TERM_WINDOW turns, sent as chat
//   Tier 2 MEDIUM-TERM : a rolling plot summary, merged every
//                        SUMMARY_INTERVAL turns and saved in state.json
//   Tier 3 LONG-TERM   : a fact log (SQLite) + a searchable vector index
//                        (vectra), searched on every turn
//   Memory cards       : facts that are always in the prompt: character
//                        facts the model picks up, plus documents you inject
//
//  Undo and retry also undo the memory of the removed turn (all tiers).
// ======================================================================

import fs from "fs";
import path from "path";
import crypto from "crypto";
import express from "express";
import multer from "multer";
import mammoth from "mammoth";
import sqlite3 from "sqlite3";
import { LocalIndex } from "vectra";
import { Document, Packer, Paragraph, TextRun } from "docx";
import { fileURLToPath } from "url";
import "dotenv/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ----------------------------------------------------------------------
// 1. SETTINGS (change them in .env)
// ----------------------------------------------------------------------
const LLM_BASE_URL = (process.env.LLM_BASE_URL || "http://127.0.0.1:5001/v1").replace(/\/+$/, "");
const LLM_API_KEY = process.env.LLM_API_KEY || "";
const LLM_MODEL = process.env.LLM_MODEL || "qwen4-35b-abliterated";
const LLM_TIMEOUT_MS = 10 * 60 * 1000;
const HOST = process.env.HOST || "127.0.0.1";   // this computer only
const PORT = Number(process.env.PORT) || 3000;
const REWRITE_PLAYER_INPUT = process.env.REWRITE_PLAYER_INPUT !== "false";

const SHORT_TERM_WINDOW = 8;   // Tier 1: turns sent as chat
const SUMMARY_INTERVAL = 5;    // Tier 2: merge the summary every N turns
const RAG_RESULTS = 5;         // Tier 3: memories recalled per turn
const EMBED_DIM = 512;

// Memory cards the model may update by itself (always in the prompt, so the
// set is fixed and small). NPCs and plot go to Tier 2 and Tier 3 instead.
const AUTO_CARD_TITLES = ["PC Appearance", "PC Inventory", "PC Status", "PC Abilities", "Current Location", "Companions"];

const CAMPAIGNS_DIR = path.join(__dirname, "campaigns");
const UPLOADS_DIR = path.join(__dirname, "uploads");
fs.mkdirSync(CAMPAIGNS_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

if (!LLM_API_KEY) {
  console.warn("WARNING: LLM_API_KEY is empty in .env. Your KoboldCpp server will refuse requests (401).");
}

// ----------------------------------------------------------------------
// 2. MODEL HELPERS
// ----------------------------------------------------------------------

/**
 * One call to the model.
 * think: false skips the model's thinking (used for the fast JSON jobs).
 * prefill: text the reply must start with, e.g. "{" to force JSON.
 * KoboldCpp returns the model's thinking separately, so the text returned
 * here is only the answer.
 */
async function llm({ system, messages, maxTokens = 1500, temperature, think = true, prefill = "" }) {
  const msgs = [];
  if (system) msgs.push({ role: "system", content: system });
  msgs.push(...messages);
  if (!think || prefill) {
    msgs.push({ role: "assistant", content: (think ? "" : "<think>\n\n</think>\n\n") + prefill });
  }
  const body = { model: LLM_MODEL, messages: msgs, max_tokens: maxTokens };
  if (temperature !== undefined) body.temperature = temperature;

  let res;
  try {
    res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(LLM_API_KEY ? { Authorization: `Bearer ${LLM_API_KEY}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      `Can't reach the model at ${LLM_BASE_URL} (${err.cause?.code || err.message}). ` +
      "Is the RunPod pod running and the SSH tunnel open (ssh runpod-llm)?"
    );
  }
  if (res.status === 401) throw new Error("The model server refused the API key. Check LLM_API_KEY in .env.");
  if (!res.ok) throw new Error(`The model server answered ${res.status}: ${(await res.text()).slice(0, 200)}`);

  const data = await res.json();
  const text = (data.choices?.[0]?.message?.content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  return prefill ? prefill + text : text;
}

/** Parse JSON from a model reply, tolerating ``` fences or stray text around it. */
function parseJson(text) {
  const t = String(text || "").replace(/```(?:json)?/gi, "").trim();
  try { return JSON.parse(t); } catch { /* try the outermost {...} or [...] */ }
  const start = t.search(/[[{]/);
  const end = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
  if (start >= 0 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { /* fall through */ }
  }
  return null;
}

/** A JSON job for the model: no thinking, reply forced to start with "{". */
async function llmJson(system, userText, maxTokens = 800) {
  const raw = await llm({ system, messages: [{ role: "user", content: userText }], maxTokens, temperature: 0.2, think: false, prefill: "{" });
  const parsed = parseJson(raw);
  if (!parsed) throw new Error(`the model did not return valid JSON (${raw.length} characters, ends with: ...${raw.slice(-80)})`);
  return parsed;
}

/**
 * Local "embedding" (from OFF AXIS): hashes each word into a 512-number
 * vector, so memories that share words with the current turn are found.
 * No API needed.
 */
function embed(text) {
  const vec = new Array(EMBED_DIM).fill(0);
  const tokens = String(text).toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    const h = crypto.createHash("md5").update(tok).digest();
    vec[h.readUInt32BE(0) % EMBED_DIM] += h[4] % 2 === 0 ? 1 : -1;
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map(v => v / norm);
}

/** Real dice from the server, because language models are bad at random numbers. */
function rollD20s(n = 5) {
  return Array.from({ length: n }, () => crypto.randomInt(1, 21));
}

// ----------------------------------------------------------------------
// 3. CAMPAIGN STATE
// ----------------------------------------------------------------------
//  Files in campaigns/<name>/:
//   chat_history.json   what the web page shows (and Tier 1)
//   state.json          Tier 2 summary
//   events.db           Tier 3 fact log
//   vector_index/       Tier 3 search index
//   memory_cards.json   always-in-prompt facts
//   story.docx          the story as a Word document

const campaigns = new Map();

/** Campaign names become folder names, so only allow safe characters. */
function cleanCampaignName(name) {
  const n = String(name || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9 _-]{0,59}$/.test(n) ? n : null;
}

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch { return fallback; }
};
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf-8");

function dbRun(db, sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, err => (err ? reject(err) : resolve())));
}
function dbAll(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
}

async function loadCampaign(name, { create = false } = {}) {
  if (campaigns.has(name)) return campaigns.get(name);

  const dir = path.join(CAMPAIGNS_DIR, name);
  if (!fs.existsSync(dir)) {
    if (!create) return null;
    fs.mkdirSync(dir, { recursive: true });
  }

  const historyPath = path.join(dir, "chat_history.json");
  if (!fs.existsSync(historyPath)) writeJson(historyPath, [{ role: "system", content: "You are a D&D narrator." }]);

  const db = new sqlite3.Database(path.join(dir, "events.db"));
  await dbRun(db, `CREATE TABLE IF NOT EXISTS events (turn INTEGER, type TEXT, summary TEXT, actors TEXT, location TEXT, items TEXT)`);

  const vectorIndex = new LocalIndex(path.join(dir, "vector_index"));
  if (!(await vectorIndex.isIndexCreated())) await vectorIndex.createIndex();

  const saved = readJson(path.join(dir, "state.json"), {});
  const cards = readJson(path.join(dir, "memory_cards.json"), []).map(c => ({
    title: c.title,
    description: c.description,
    source: c.source || "auto",
    turn: c.turn ?? 0,
    history: c.history || [],
  }));

  const state = {
    name,
    dir,
    history: readJson(historyPath, []),
    summary: saved.summary || "",              // Tier 2
    lastSummaryTurn: saved.lastSummaryTurn || 0,
    db,                                        // Tier 3
    vectorIndex,                               // Tier 3
    cards,
    queue: Promise.resolve(),                  // memory jobs run one at a time
  };
  if (!fs.existsSync(path.join(dir, "story.docx"))) await writeStoryDocx(state);
  campaigns.set(name, state);
  return state;
}

function saveCampaign(state) {
  writeJson(path.join(state.dir, "chat_history.json"), state.history);
  writeJson(path.join(state.dir, "state.json"), { summary: state.summary, lastSummaryTurn: state.lastSummaryTurn });
  writeJson(path.join(state.dir, "memory_cards.json"), state.cards);
}

/** Run a memory job after the previous ones (so the index is never written twice at once). */
function enqueue(state, label, job) {
  state.queue = state.queue.then(job).catch(err => console.error(`ERROR while ${label}:`, err.message));
  return state.queue;
}

/** The turns so far: [{turn, player, original, dm}], turn 1 first. */
function turnsOf(history) {
  const turns = [];
  let pending = null;
  for (const msg of history) {
    if (msg.role === "narrative" || msg.role === "user") pending = msg;
    else if (msg.role === "assistant") {
      turns.push({
        turn: turns.length + 1,
        player: pending?.content || "",
        original: pending?.original || pending?.content || "",
        dm: msg.content,
      });
      pending = null;
    }
  }
  return turns;
}

/** Drop the last turn (the player's message and the DM's reply). Returns it, or null. */
function popLastTurn(state) {
  const turns = turnsOf(state.history);
  if (!turns.length) return null;
  let i = state.history.length - 1;
  while (i >= 0 && state.history[i].role !== "assistant") i--;                      // the last DM reply
  let j = i - 1;
  while (j >= 0 && !["narrative", "user"].includes(state.history[j].role)) j--;     // the player's turn before it
  state.history.splice(j >= 0 ? j : i);
  return turns[turns.length - 1];
}

// ----------------------------------------------------------------------
// 4. MEMORY: TIER 2 (summary) AND TIER 3 (facts + search)
// ----------------------------------------------------------------------

async function recallMemories(state, queryText) {
  try {
    const results = await state.vectorIndex.queryItems(embed(queryText), "", RAG_RESULTS);
    if (results.length) return results.map(r => `- ${r.item.metadata.text}`).join("\n");
  } catch (err) {
    console.error("[Tier 3] recall failed:", err.message);
  }
  return "No specific long-term memories were recalled.";
}

/** After each turn: store the event (Tier 3) and update character facts (memory cards). */
async function learnFromTurn(state, turn, playerText, dmText) {
  const out = await llmJson(
    `You are an event analysis engine for a D&D campaign. Read the turn and respond ONLY with a JSON object:
{"event": {"type": "combat|dialogue|travel|discovery|other", "summary": "<one sentence>", "actors": ["names"], "location": "<place or Unknown>", "items": ["items"]},
 "facts": [{"title": "<one of: ${AUTO_CARD_TITLES.join(", ")}>", "description": "<the complete, current state for that title>"}]}
"facts" holds only titles whose state CHANGED this turn, at most one entry per title. Each description replaces the old one, so write the full current state (e.g. the whole inventory), not just the change, in at most 40 words. Use [] if nothing changed.
Current state:
${state.cards.filter(c => AUTO_CARD_TITLES.includes(c.title)).map(c => `- ${c.title}: ${c.description}`).join("\n") || "(nothing recorded yet)"}`,
    `Player: ${playerText}\nDM: ${dmText}`,
    1600
  );

  const ev = out.event || {};
  const eventText = `Turn ${turn}: ${ev.summary || "Something happened."}`;
  await state.vectorIndex.insertItem({ vector: embed(eventText), metadata: { text: eventText, turn } });
  await dbRun(state.db, `INSERT INTO events (turn, type, summary, actors, location, items) VALUES (?, ?, ?, ?, ?, ?)`, [
    turn,
    ev.type || "unknown",
    ev.summary || "",
    JSON.stringify(ev.actors || []),
    ev.location || "Unknown",
    JSON.stringify(ev.items || []),
  ]);
  console.log(`[Tier 3] Turn ${turn} remembered: ${ev.summary}`);

  const facts = (Array.isArray(out.facts) ? out.facts : [])
    .map(f => ({ title: AUTO_CARD_TITLES.find(t => t.toLowerCase() === String(f?.title || "").trim().toLowerCase()), description: f?.description }))
    .filter(f => f.title && f.description);
  for (const f of facts) setCard(state, f.title, String(f.description), "auto", turn);
  if (facts.length) console.log(`[Cards] Turn ${turn} updated: ${facts.map(f => f.title).join(", ")}.`);
  saveCampaign(state);
}

/** Add or change a memory card, keeping its old versions so undo can restore them. */
function setCard(state, title, description, source, turn) {
  const card = state.cards.find(c => c.title.toLowerCase() === title.toLowerCase());
  if (!card) {
    state.cards.push({ title, description, source, turn, history: [] });
  } else if (card.description !== description) {
    card.history.push({ description: card.description, turn: card.turn, source: card.source });
    Object.assign(card, { description, source, turn });
  }
}

/** Tier 2: merge the summary with the turns since it was last updated. */
async function updateSummary(state) {
  const turns = turnsOf(state.history);
  const upTo = turns.length;
  const fresh = turns.filter(t => t.turn > state.lastSummaryTurn);
  if (!fresh.length) return;
  const text = fresh.map(t => `Turn ${t.turn}\nPLAYER: ${t.player}\nDM: ${t.dm}`).join("\n\n");
  const summary = await llm({
    system:
      "You maintain a rolling plot summary for a D&D campaign. Merge the PREVIOUS SUMMARY with the NEW TURNS " +
      "into one updated summary of at most about 400 words. Keep strict chronological order. Prioritise: active " +
      "NPCs and how they feel about the player, the current location, unresolved plot threads, and facts that must " +
      "not be contradicted. Output ONLY the summary text.",
    messages: [{ role: "user", content: `PREVIOUS SUMMARY:\n${state.summary || "(none yet)"}\n\nNEW TURNS:\n${text}` }],
    maxTokens: 900,
    temperature: 0.2,
    think: false,
  });
  // If a turn it summarised was undone or retried meanwhile, throw this summary away.
  const now = turnsOf(state.history);
  if (now.length < upTo || now[upTo - 1].dm !== turns[upTo - 1].dm) return;
  state.summary = summary;
  state.lastSummaryTurn = upTo;
  saveCampaign(state);
  console.log(`[Tier 2] Summary updated (covers turns 1-${upTo}).`);
}

/** Undo the memory of every turn from `fromTurn` on (all tiers + cards). */
async function forgetFrom(state, fromTurn) {
  await dbRun(state.db, `DELETE FROM events WHERE turn >= ?`, [fromTurn]);
  const items = await state.vectorIndex.listItems();
  const stale = items.filter(i => (i.metadata?.turn ?? 0) >= fromTurn).map(i => i.id);
  if (stale.length) await state.vectorIndex.deleteItems(stale);

  state.cards = state.cards.filter(card => {
    while (card.turn >= fromTurn && card.turn > 0) {   // changed by a removed turn
      const prev = card.history.pop();
      if (!prev) return false;                         // the card was new then: remove it
      Object.assign(card, prev);
    }
    return true;
  });

  if (state.lastSummaryTurn >= fromTurn) {             // the summary covered removed turns
    state.summary = "";
    state.lastSummaryTurn = 0;
  }
  saveCampaign(state);
  console.log(`[Memory] Forgot turn ${fromTurn} onward (${stale.length} long-term memories removed).`);
}

/** Jobs to run after a turn is added, without making the player wait. */
function afterTurn(state, turn, playerText, dmText) {
  enqueue(state, "learning from the turn", () => learnFromTurn(state, turn, playerText, dmText));
  if (turn - state.lastSummaryTurn >= SUMMARY_INTERVAL) {
    enqueue(state, "updating the summary", () => updateSummary(state));
  }
}

// ----------------------------------------------------------------------
// 5. STORY DOCUMENT
// ----------------------------------------------------------------------

function novelClean(text) {
  return String(text).replace(/\[.*?\]/g, "").replace(/\(.*?\)/g, "").trim();
}

async function writeStoryDocx(state) {
  const paragraphs = state.history
    .filter(m => m.role === "narrative" || m.role === "assistant")
    .map(m => novelClean(m.content))
    .filter(Boolean);
  if (!paragraphs.length) paragraphs.push("The story begins...");
  const doc = new Document({
    sections: [{ children: paragraphs.map(t => new Paragraph({ children: [new TextRun(t)], spacing: { after: 200 } })) }],
  });
  fs.writeFileSync(path.join(state.dir, "story.docx"), await Packer.toBuffer(doc));
}

// ----------------------------------------------------------------------
// 6. THE DUNGEON MASTER
// ----------------------------------------------------------------------

const LENGTHS = {
  short: "Your response must be very brief and to the point: a single short paragraph about the immediate action.",
  medium: "Write a standard, well-paced response of 2-3 paragraphs.",
  long: "Write a richer response of 3-5 paragraphs with descriptive detail.",
};

function dmRules(state, responseLength) {
  const cards = state.cards.map(c => `- ${c.title}: ${c.description}`).join("\n") || "None yet.";
  return `You are a collaborative narrator and Dungeon Master for a D&D campaign. Strictly follow these rules:

1. Write as a continuous fantasy novel: use "quotes" for dialogue, plain text for narration, (parentheses) for OOC/meta, and [brackets] for player direction.
2. NEVER invent the player's own actions or dialogue.
3. ALWAYS cross-reference the campaign memory below.

PREMIUM DUNGEON MASTER RULES:
1. ENEMY VARIETY: each new or recurring enemy NPC has an archetype (Arrogant, Calculating, Ruthless, Honorable). If several foes are present, give them at least two different personalities.
2. SCENE-INITIATED EVENTS: at least every 5-10 turns an NPC or the environment acts without waiting for the player (a stealthy ambush, an ally with hidden motives, rumours or accidents causing complications).
3. PROACTIVE NPCs: do not always end by passively waiting for the player. After the result of the player's action, an NPC often takes the initiative: a question, a command, walking away, a new task, an emotional reaction.
4. PLOT TWISTS: introduce an unexpected twist every 3-8 turns if the player hasn't. Allies are not always trustworthy.
5. NO EARLY EPILOGUE: never skip to the end unless the player asks or the main quest is clearly complete. After one segment, continue to the next or let the player decide.
6. LORE DISCIPLINE: NPCs know only medieval fantasy concepts. If the player uses a modern word ('police', 'movie'), NPCs must not repeat it naturally; they react with confusion or interpret it through a fantasy lens.
7. MANDATORY CONSEQUENCES: every nontrivial or risky action needs a d20 check. Use the PRE-ROLLED DICE in the player's message in order (add sensible modifiers). On success describe the positive outcome; on failure apply an immediate setback (injury, item loss, ambush, time penalty, trouble for allies). Never allow repeated wins without cost.
8. TRIVIAL ACTIONS: only truly simple actions ("I walk across the room") succeed automatically.
9. DICE ROLLS: show brief results in OOC form, e.g. (d20 = 7 + 2 = 9, failure), unless the player asks otherwise.
10. NARRATIVE DEPTH: vivid sensory detail; give recurring NPCs 1-2 speech quirks; in combat suggest tactical options in [brackets].
11. TRIGGER TAGS: if the player writes [TWIST REQUEST], [DANGER], [BETRAYAL] or similar, introduce that event at once.
12. SELF-CORRECTION: if you forget a rule, admit it briefly in (parentheses) and continue.
13. NPC RELATIONSHIPS: NPCs remember how the player treated them and act accordingly.
14. CHARACTER CONSEQUENCES: draw reactions from the character's established facts in MEMORY CARDS (a known thief makes merchants hide their goods; a noble gets deference but also demands).

POLISHING: keep the narrative voice, add cinematic detail for dramatic moments or [CINEMATIC], and never jump back in time unless the player directs it. Add a (Note: ...) ONLY when the player's action contradicts the established facts; otherwise add no notes.
${LENGTHS[responseLength] || LENGTHS.medium}

=== CAMPAIGN MEMORY ===
[MEMORY CARDS - established facts, always true]
${cards}

[PLOT SUMMARY - medium-term memory]
${state.summary || "The story has just begun; no summary yet."}
=== END CAMPAIGN MEMORY ===`;
}

async function rewritePlayerInput(input) {
  try {
    const out = await llm({
      messages: [{
        role: "user",
        content: `Rewrite this player action as immersive third-person narrative prose:\n"${input}"\n\nOutput ONLY the rewritten text with no additional commentary.`,
      }],
      maxTokens: 400,
      temperature: 0.3,
      think: false,
    });
    return out || input;
  } catch (err) {
    console.warn("Input rewrite failed, using the original:", err.message);
    return input;
  }
}

/** The DM's reply for one player action. */
async function narrate(state, originalMessage, enhancedInput, responseLength) {
  const recalled = await recallMemories(state, `${originalMessage}\n${enhancedInput}`);   // Tier 3
  const recent = turnsOf(state.history).slice(-SHORT_TERM_WINDOW);                         // Tier 1
  const dice = rollD20s();
  console.log(`[Dice] d20s for this turn: ${dice.join(", ")}`);

  const messages = [
    ...recent.flatMap(t => [{ role: "user", content: t.player }, { role: "assistant", content: t.dm }]),
    {
      role: "user",
      content:
        `[RECALLED LONG-TERM MEMORIES - earlier events that may matter now]\n${recalled}\n\n` +
        `[PRE-ROLLED DICE - d20 results for this turn, use in order]\n${dice.join(", ")}\n\n` +
        `My intended action is: "${originalMessage}"\n` +
        `The narrative continuation of my action is: "${enhancedInput}"\n\n` +
        "Based on my intent and the narrative continuation, describe what happens next.",
    },
  ];

  const system = dmRules(state, responseLength);
  let reply = await llm({ system, messages, maxTokens: 6000, temperature: 0.8 });
  if (!reply) {   // it used all its room on thinking: ask again without thinking
    reply = await llm({ system, messages, maxTokens: 3000, temperature: 0.8, think: false });
  }
  if (!reply) throw new Error("The model returned an empty reply.");
  return reply
    .replace(/\s*\[OOC:[^\]]*\]\s*/gi, " ")
    .replace(/^\s*DM:\s*/i, "")
    .trim();
}

/** Turn text into memory cards (for injected stories and documents). */
async function injectFacts(state, text) {
  const out = await llmJson(
    'You are a data extraction bot. Break the text into distinct, specific facts. Respond ONLY with a JSON object: {"facts": [{"title": "<short unique category>", "description": "<one concise sentence>"}]}',
    text.slice(0, 40000),
    2000
  );
  const facts = Array.isArray(out.facts) ? out.facts.filter(f => f?.title && f?.description) : [];
  for (const f of facts) setCard(state, String(f.title).slice(0, 60), String(f.description), "injected", 0);
  saveCampaign(state);
  return facts.length;
}

// ----------------------------------------------------------------------
// 7. WEB API (used by public/script.js)
// ----------------------------------------------------------------------

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

const upload = multer({ dest: UPLOADS_DIR, limits: { fileSize: 10 * 1024 * 1024 } });   // 10 MB

/** Find the campaign named in a request, or answer with an error and return null. */
async function campaignFrom(req, res, { create = false } = {}) {
  const name = cleanCampaignName(req.body?.campaignName ?? req.query?.campaignName ?? req.params?.name);
  if (!name) {
    res.status(400).json({ error: "Campaign names may use letters, numbers, spaces, - and _ (up to 60)." });
    return null;
  }
  const state = await loadCampaign(name, { create });
  if (!state) res.status(404).json({ error: `No campaign called "${name}".` });
  return state;
}

const sendError = (res, where, err) => {
  console.error(`ERROR in ${where}:`, err.message);
  res.status(500).json({ error: err.message });
};

app.get("/api/campaigns", (req, res) => {
  try {
    const names = fs.readdirSync(CAMPAIGNS_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory() && cleanCampaignName(d.name))
      .map(d => ({ name: d.name, mtime: fs.statSync(path.join(CAMPAIGNS_DIR, d.name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .map(d => d.name);
    res.json(names);
  } catch (err) { sendError(res, "listing campaigns", err); }
});

app.post("/api/campaigns/start", async (req, res) => {
  try {
    const state = await campaignFrom(req, res, { create: true });
    if (state) res.json(state.history);
  } catch (err) { sendError(res, "starting a campaign", err); }
});

app.post("/api/chat", async (req, res) => {
  const message = String(req.body?.message || "").trim();
  if (!message) return res.status(400).json({ error: "Type an action first." });
  try {
    const state = await campaignFrom(req, res);
    if (!state) return;
    // The server keeps the real history; the copy the page sends is ignored.
    const isDialogue = message.includes('"');
    const enhancedInput = REWRITE_PLAYER_INPUT && !isDialogue ? await rewritePlayerInput(message) : message;
    const reply = await narrate(state, message, enhancedInput, req.body.responseLength);

    state.history.push({ role: "narrative", content: enhancedInput, original: message }, { role: "assistant", content: reply });
    saveCampaign(state);
    await writeStoryDocx(state);
    afterTurn(state, turnsOf(state.history).length, enhancedInput, reply);
    res.json({ reply, updatedHistory: state.history });
  } catch (err) { sendError(res, "/api/chat", err); }
});

app.post("/api/retry", async (req, res) => {
  try {
    const state = await campaignFrom(req, res);
    if (!state) return;
    await state.queue;   // let the memory jobs of the last turn finish first
    const last = popLastTurn(state);
    if (!last) return res.status(400).json({ error: "There is no turn to retry yet." });
    await forgetFrom(state, last.turn);

    const reply = await narrate(state, last.original, last.player, req.body.responseLength);
    state.history.push({ role: "narrative", content: last.player, original: last.original }, { role: "assistant", content: reply });
    saveCampaign(state);
    await writeStoryDocx(state);
    afterTurn(state, last.turn, last.player, reply);
    res.json({ reply, updatedHistory: state.history });
  } catch (err) { sendError(res, "/api/retry", err); }
});

app.post("/api/undo", async (req, res) => {
  try {
    const state = await campaignFrom(req, res);
    if (!state) return;
    await state.queue;
    const last = popLastTurn(state);
    if (last) await forgetFrom(state, last.turn);
    saveCampaign(state);
    await writeStoryDocx(state);
    res.json(state.history);
  } catch (err) { sendError(res, "/api/undo", err); }
});

app.get("/api/download-story", async (req, res) => {
  try {
    const state = await campaignFrom(req, res);
    if (!state) return;
    await writeStoryDocx(state);
    res.download(path.join(state.dir, "story.docx"), `${state.name}-story.docx`);
  } catch (err) { sendError(res, "downloading the story", err); }
});

app.post("/api/inject-story", async (req, res) => {
  const description = String(req.body?.description || "").trim();
  if (!description) return res.status(400).json({ error: "Some text to remember is required." });
  try {
    const state = await campaignFrom(req, res);
    if (!state) return;
    const n = await injectFacts(state, description);
    res.json({ message: `Added ${n} fact(s) to memory.` });
  } catch (err) { sendError(res, "/api/inject-story", err); }
});

app.post("/api/inject-docx", upload.single("document"), async (req, res) => {
  const file = req.file;
  try {
    if (!file) return res.status(400).json({ error: "A .docx file is required." });
    if (!/\.docx$/i.test(file.originalname)) return res.status(400).json({ error: "Only .docx files can be read." });
    const state = await campaignFrom(req, res);
    if (!state) return;
    const { value } = await mammoth.extractRawText({ path: file.path });
    if (!value.trim()) return res.status(400).json({ error: "Could not read any text from the document." });
    const n = await injectFacts(state, value);
    res.json({ message: `Document read: ${n} fact(s) added to memory.` });
  } catch (err) {
    sendError(res, "/api/inject-docx", err);
  } finally {
    if (file) fs.rm(file.path, { force: true }, () => {});
  }
});

/** See what a campaign remembers in each tier: /api/campaigns/<name>/memory */
app.get("/api/campaigns/:name/memory", async (req, res) => {
  try {
    const state = await campaignFrom(req, res);
    if (!state) return;
    res.json({
      tier1_recentTurns: turnsOf(state.history).slice(-SHORT_TERM_WINDOW),
      tier2_summary: { text: state.summary, coversTurns: state.lastSummaryTurn },
      tier3_events: await dbAll(state.db, "SELECT * FROM events ORDER BY turn"),
      memoryCards: state.cards,
    });
  } catch (err) { sendError(res, "reading memory", err); }
});

app.listen(PORT, HOST, () => {
  console.log(`AI Dungeon Master running at http://127.0.0.1:${PORT} (this computer only)`);
  console.log(`Model: ${LLM_BASE_URL} | Tier 1: ${SHORT_TERM_WINDOW} turns | Tier 2: every ${SUMMARY_INTERVAL} turns | Tier 3: top ${RAG_RESULTS}`);
});
