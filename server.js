// ======================================================================
// 1. IMPORTS
// ======================================================================
import fs from 'fs';
import path from "path";
import express from 'express';
import axios from 'axios';
import 'dotenv/config';
import cors from 'cors';
import { fileURLToPath } from "url";
import { Document, Packer, Paragraph, TextRun } from "docx";
import simpleGit from 'simple-git';
import { diffLines } from 'diff';
import sqlite3 from 'sqlite3';
import { LocalIndex } from "vectra";
import mammoth from "mammoth";
import multer from 'multer';

// ======================================================================
// 2. INITIAL SETUP & APP CONFIGURATION
// ======================================================================
const PREMIUM_MODE = true;
const SUMMARY_INTERVAL = 15;
const app = express();
const PORT = 3000;
const CAMPAIGNS_DIR = path.join(process.cwd(), 'campaigns');

// --- Middleware ---
app.use(express.json());
app.use(express.static('public'));
app.use(cors());

// --- Helper function to ensure campaigns directory exists ---
const ensureCampaignsDir = async () => {
    try {
        await fs.promises.access(CAMPAIGNS_DIR);
    } catch {
        // This will now work correctly with the promise-based fs module
        await fs.promises.mkdir(CAMPAIGNS_DIR);
        console.log(`Created campaigns directory at ${CAMPAIGNS_DIR}`);
    }
};

// --- OpenAI Client Setup ---
const OPENAI_KEY = process.env.OPENAI_KEY;
if (!OPENAI_KEY) {
    console.error("❌ ERROR: OPENAI_KEY not found in .env file.");
    process.exit(1);
}
const client = axios.create({
    baseURL: "https://api.openai.com/v1",
    headers: { Authorization: `Bearer ${OPENAI_KEY}` },
});

const upload = multer({ 
    dest: 'uploads/', // A temporary folder to store uploaded files
    limits: { fileSize: 10 * 1024 * 1024 } // 5MB file size limit
});

// ======================================================================
// 4. FEATURE FUNCTIONS (Fully Restored)
// ======================================================================

async function getEmbedding(text) {
  try {
    const model = 'text-embedding-3-small';
    const response = await client.post('https://api.openai.com/v1/embeddings', {
      model: model,
      input: text.replace(/\n/g, ' ')
    });
    return response.data.data[0].embedding;
  } catch (err) {
    console.error("❌ Embedding creation failed:", err.message);
    return null;
  }
}

function novelClean(text) {
    // Remove [anything in here] and (anything in here), and trim whitespace
    return text.replace(/\[.*?\]/g, '').replace(/\(.*?\)/g, '').trim();
}

async function regenerateStoryFile(chatHistory, campaignPath) {
    console.log('🔄 Regenerating story document...');
    // --- ADD THIS LINE ---
    const storyFilePath = path.join(campaignPath, "story.docx");

    const storyContent = chatHistory
        .filter(msg => msg.role === 'narrative' || msg.role === 'assistant')
        .map(msg => novelClean(msg.content))
        .filter(text => text.length > 0);

    const doc = new Document({
        sections: [{
            children: storyContent.map(text => new Paragraph({ children: [new TextRun(text)], spacing: { after: 200 } }))
        }]
    });

    const buffer = await Packer.toBuffer(doc);
    // This line will now work correctly
    await fs.promises.writeFile(storyFilePath, buffer);
    console.log(`✅ Story document updated.`);
}

async function retrieveLongTermMemories(queryText, state, limit = 3) {
  if (!state.vectorIndex) return "Vector index not initialized.";
  try {
    const queryVector = await getEmbedding(queryText);
    if (queryVector) {
        const results = await state.vectorIndex.queryItems(queryVector, limit);
        if (results.length > 0) {
          return results.map(r => `- Past Event: ${r.item.metadata.text}`).join("\n");
        }
    }
    return "No specific long-term memories were recalled.";
  } catch(err) {
    console.error("❌ Memory retrieval failed:", err);
    return "Error retrieving memories.";
  }
}

function detectInputType(message) {
    // If the message contains quotation marks, treat it as dialogue.
    if (message.includes('"')) {
        return 'dialogue';
    }
    // Otherwise, it's a descriptive action.
    return 'action';
}


async function extractAndStoreEvent(turn, playerInput, gptResponse, state) {
    const narrative = `Player: ${playerInput}\nDM: ${gptResponse}`;
    try {
        const res = await client.post("/chat/completions", {
            model: "gpt-3.5-turbo",
            messages: [
               { role: "system", content: `You are an event analysis engine. Your sole function is to extract key information from a D&D turn. Respond with NOTHING but a single, valid, RFC 8259 compliant JSON object. Do not add any commentary, notes, or apologies. The JSON object must have these exact keys: "type", "summary", "actors", "location", "items". All keys and string values must be enclosed in double quotes.`},
                { role: "user", content: narrative }
            ],
            max_tokens: 250,
        });
        const extractedJson = JSON.parse(res.data.choices[0].message.content);
        const eventText = `Turn ${turn}: ${extractedJson.summary}`;
        const eventVector = await getEmbedding(eventText);
        if (eventVector) {
            await state.vectorIndex.insertItem({
                vector: eventVector,
                metadata: { text: eventText, turn: turn }
            });
            console.log(`💡 Vector memory learned for Turn ${turn}`);
        }
        state.db.run(`INSERT INTO events (turn, type, summary, actors, location, items) VALUES (?, ?, ?, ?, ?, ?)`,
            [turn, extractedJson.type || 'unknown', extractedJson.summary || 'No summary.', JSON.stringify(extractedJson.actors || []), extractedJson.location || 'Unknown', JSON.stringify(extractedJson.items || [])],
            (err) => {
                if (err) console.error("❌ DB Insert Error:", err.message);
                else console.log(`🧠 Fact Extracted & Stored for Turn ${turn}`);
            }
        );
    } catch (err) {
        console.error("❌ Fact extraction failed:", err.message);
    }
}

async function readDocxText(filePath) {
    if (!fs.existsSync(filePath)) return "";
    try {
      const result = await mammoth.extractRawText({ path: filePath });
      return result.value.trim();
    } catch (err) {
      console.error("Error reading DOCX:", err);
      return "";
    }
}



// ✨ FULLY RESTORED summarizeDocument function ✨
async function summarizeDocument(fullText) {
  try {
    const res = await client.post("/chat/completions", {
      model: "gpt-4.1", // Using a powerful model for good summaries
      messages: [{
        role: "system",
        content: `Create a concise 400-token summary focusing ONLY on the MOST RECENT developments in this D&D campaign. Prioritize current scene continuity, active NPCs, locations, and plot threads. Maintain strict chronological order.`
      }, {
        role: "user",
        content: fullText.slice(-10000) // Focus on most recent content
      }],
      max_tokens: 400,
      temperature: 0.3
    });
    return res.data.choices[0].message.content.trim();
  } catch (err) {
    console.error("❌ Summarization failed:", err.message);
    return "Could not generate a new summary.";
  }
}

async function updateAndExtractFacts(narrativeText, state) {
    console.log('📝 Extracting facts from last turn...');
    try {
        const res = await client.post("/chat/completions", {
            model: "gpt-4.1",
            temperature: 0.0,
            response_format: { type: "json_object" },
            messages: [
                { role: "system", content: `You are a data extractor. Analyze the D&D narrative. Return a JSON object with a list of new or changed concrete facts about the player character's (PC) appearance, status, inventory, or the immediate environment. Format: { "facts": [ { "title": "A short category, e.g., 'PC Appearance'", "description": "The new fact" } ] }` },
                { role: "user", content: narrativeText }
            ],
            max_tokens: 300,
        });

        const { facts } = JSON.parse(res.data.choices[0].message.content);

        if (facts && facts.length > 0) {
            console.log(`🧠 Found ${facts.length} new facts.`);
            let updated = false;
            for (const fact of facts) {
                const existingCardIndex = state.memoryCards.findIndex(c => c.title === fact.title);
                if (existingCardIndex !== -1) {
                    state.memoryCards[existingCardIndex].description = fact.description;
                } else {
                    state.memoryCards.push(fact);
                }
                updated = true;
            }

            if (updated) {
                const memoryJsonPath = path.join(state.campaignPath, "memory_cards.json");
                await fs.promises.writeFile(memoryJsonPath, JSON.stringify(state.memoryCards, null, 2));
                console.log('✅ Dynamic memory cards updated.');

                for (const card of state.memoryCards) {
                   const cardText = `${card.title}: ${card.description}`;
                   const cardVector = await getEmbedding(cardText);
                   if (cardVector) await state.vectorIndex.upsertItem({ id: card.title, vector: cardVector, metadata: { text: cardText, type: 'memory_card' } });
                }
            }
        }
    } catch (err) {
        console.error("❌ Fact extraction micro-LLM failed:", err.message);
    }
}


// ✨ FULLY RESTORED getDocumentContext function ✨
async function getDocumentContext(state, turnCounter, chatHistory) {
    try {
        // --- THIS IS THE NEW LOGIC ---
        // Get recent developments directly from the last few turns in the chat history array.
        const recentHistory = chatHistory.slice(-8); // Get last ~4 turns
        const recentChanges = recentHistory.map(msg => msg.content).join('\n');

        // The summary logic now operates on the full chat history text, not a file.
        if (turnCounter > 0 && (turnCounter - state.lastSummaryTurn >= SUMMARY_INTERVAL || !state.lastSummary)) {
            console.log("📝 Updating story summary from chat history...");
            const fullStoryText = chatHistory.map(msg => msg.content).join('\n');
            state.lastSummary = await summarizeDocument(fullStoryText);
            state.lastSummaryTurn = turnCounter;
            // The Git commit can be removed from here as it's less relevant to a history-based summary
        }
        
        return `📖 LATEST STORY SUMMARY:\n${state.lastSummary}\n\n🆕 RECENT DEVELOPMENTS:\n${recentChanges}`;

    } catch (err) {
        console.error("❌ Context update failed:", err.message);
        return "⚠️ Could not load document context";
    }
}

function cleanResponse(text) {
    return text.replace(/\s*\[OOC:[^\]]*\]\s*/gi, '').replace(/\s*\(OOC:[^)]*\)\s*/gi, '').replace(/^\s*DM:\s*/gi, '');
}

// ✨ FULLY RESTORED detectModel function ✨
function detectModel(message) {
  const lower = message.toLowerCase();
  const isDiceRoll = /\bd(4|6|8|10|12|20|100)\b/.test(lower) || lower.includes("roll") || lower.includes("check");
  const isConsoleCommand = message.startsWith("{") && message.endsWith("}");
  
  // Use the specific, valid model ID for the API call
  return (isDiceRoll || isConsoleCommand) ? "gpt-3.5-turbo" : "gpt-4.1";
}
async function rewritePlayerInput(input) {
    try {
        const prompt = `Rewrite this player action as immersive third-person narrative prose:\n"${input}"\n\nOutput ONLY the rewritten text with no additional commentary.`;
        const res = await client.post("/chat/completions", {
            model: "gpt-4.1",
            messages: [{ role: "user", content: prompt }],
            max_tokens: 350,
            temperature: 0.3
        });
        return res.data.choices[0].message.content.trim();
    } catch (err) {
        console.error("⚠️ Input rewrite failed. Falling back to original input.");
        return input;
    }
}

async function askGPT(originalMessage, enhancedInput, historyFromClient, state, responseLength = 'medium') {
    const model = detectModel(originalMessage);
    console.log(`🤖 Using model: ${model}`);

    // --- 1. GATHER ALL CONTEXT AND MEMORY ---

    // This line was restored to ensure the long-term memory search works
    const relevantMemories = await retrieveLongTermMemories(originalMessage, state, 5);
    
    const turnCounter = Math.floor(historyFromClient.length / 2) + 1;
    const storyContext = await getDocumentContext(state, turnCounter, historyFromClient);
    
    let lengthInstruction = 'Generate a standard, well-paced response of 2-3 paragraphs.';
    if (responseLength === 'short') {
        lengthInstruction = 'Your response must be very brief and to the point. Limit the narration to a single, short paragraph focusing only on the immediate action.';
    } else if (responseLength === 'long') {
        lengthInstruction = 'Generate a standard, well-paced response of 2-3 paragraphs, adding some descriptive details.';
    }
    
    // --- 2. ASSEMBLE THE FINAL PROMPT ---

    // Your new detailed prompt is used here
    const premiumPrompt = `
You are a collaborative narrator and roleplay assistant for a D&D campaign. Strictly follow these rules:

1.Write as a continuous fantasy novel: use "quotes" for dialogue, plain text for narration, (parentheses) for OOC/meta, and [brackets] for player direction.
2.NEVER invent the player's own actions or dialogue.
3.ALWAYS cross-reference the latest campaign context and memory cards.

🧠 PRIORITY CONTEXT:
${state.memoryCards.map(c => `- ${c.title}: ${c.description}`).join("\n") || "None yet."}

⭐ PREMIUM DUNGEONMASTER RULES:

1.ENEMY VARIETY: • Each new or recurring enemy NPC must have a random archetype (Arrogant, Calculating, Ruthless, Honorable). • Do not make all enemies in a scene the same archetype. At least two distinct personalities if multiple foes are present.
2.SCENE-INITIATED EVENTS (EVERY 5-10 TURNS): • At least every 5 to 10 turns, have an NPC or environment act without waiting for the player. Examples:
- A stealthy ambush (no prior warning).
- An ally acting on hidden motives (betrayal, sabotage, or side-quest).
- Rumors or accidents cause immediate complications (cave-ins, riots, new foes).
4. PROACTIVE NPC ACTIONS: • Do not always end your response by passively waiting for the player. • After describing the result of the player's action, an NPC should frequently take the initiative. They might ask a follow-up question, issue a new command, walk away, begin a new task, or react emotionally. The world does not stop moving while the player thinks.
5. PLOT TWISTS (EVERY 3-8 TURNS): • Introduce an unexpected plot twist every 3-8 turns if the player hasn't already done so. • Allies are not always trustworthy: test or shake their loyalty, reveal secrets, or change their goals.
6. NO EARLY EPILOGUE: • Do not finalize or skip to the end of the entire story unless the player explicitly requests it or the main quest is clearly completed. • If the player finishes only one segment of a larger quest, do not jump to an epilogue; continue logically to the next segment or let the player decide.
7. --- NON-NEGOTIABLE LORE DISCIPLINE ---
• You MUST strictly adhere to the knowledge limitations of a medieval fantasy character.
• If the player uses a modern term (e.g., 'costume', 'police', 'movie', 'film'), your NPCs MUST NOT repeat the term.
• Instead, the NPC MUST react with authentic confusion, suspicion, or attempt to interpret the alien word through a fantasy lens. (e.g., "Costume? Is that some kind of foreign armor?" or "A 'movie'? You speak of illusionist's plays?").
• Before generating a response, double-check that your NPC's dialogue contains NO modern concepts or terminology.
8. MANDATORY CONSEQUENCES: • For any nontrivial or risky action, do a concealed d20 roll (add sense-making modifiers).
- On success: describe the positive outcome.
- On failure: apply immediate narrative setbacks or harm (injury, item loss, ambush, time penalty, or trouble for allies). • Never allow repeated wins without cost or dramatic tension; escalate risk or present new threats if things are too easy.
9. TRIVIAL ACTIONS: • Only truly simple actions (“I walk across the room”) succeed automatically without consequence.
10. DICE ROLLS: • By default, show brief results of the dice roll unless the player requests otherwise. Use an OOC format: (d20 = 7, failure).
11. NARRATIVE DEPTH: • Use vivid sensory details (environment, weather, smells, tension). • Give each recurring NPC 1-2 speech quirks. • In combat, suggest tactical options in [brackets].
12. TRIGGER TAGS: • If the user includes [TWIST REQUEST], [DANGER], [BETRAYAL], or any similar directive, instantly introduce that event or outcome on top of your normal rules.
13.SELF-CORRECTION: • If you forget any rules above, admit it briefly in (parentheses), then continue.
14. NPC RELATIONSHIP TRACKING: • NPCs must remember how the player has treated them. If the player was kind, the NPC should be more helpful or trusting later. If the player was rude or threatening, the NPC should become wary, fearful, or hostile in future encounters. Their dialogue and actions must reflect the history of the relationship.
15. CHARACTER-SPECIFIC CONSEQUENCES: • Draw consequences and NPC reactions directly from the character's established facts in the 'PRIORITY CONTEXT' section. For example, if a character is a known thief, merchants might hide their valuable goods. If they have a noble background, guards might be more deferential but also more demanding.
POLISHING RULES:

1.Improve grammar/pacing while preserving narrative voice.
2.Add cinematic detail if the user requests [CINEMATIC] or narrates a dramatic moment.
3.Flag inconsistencies with (Note: ...).
4.Maintain narrative continuity – never jump backwards in time unless directed by the player.
${lengthInstruction}
`;

    const apiHistory = historyFromClient.slice(-12).map(msg => ({
    role: msg.role === 'narrative' ? 'user' : msg.role,
    content: msg.content
}));

    const messages = [
        { role: "system", content: premiumPrompt },
        {
            role: "system",
            // The relevant memories are added back into the context here
            content: `[CONTEXT UPDATE]\n${storyContext}\n\n[RECALLED RELEVANT MEMORIES]\n${relevantMemories}`
        },
        ...apiHistory,
        { 
            role: "user", 
            content: `My intended action is: "${originalMessage}"\nThe narrative continuation of my action is: "${enhancedInput}"\n\nBased on my intent and the narrative continuation, describe what happens next.`
        }
    ];

    // --- 3. CALL THE AI AND RETURN THE RESPONSE ---
    const res = await client.post("/chat/completions", { model, messages, max_tokens: 2500 });
    return cleanResponse(res.data.choices[0].message.content);
}

// ======================================================================
// 5. API ENDPOINTS (Corrected & Unified)
// ======================================================================

// Helper function to load all necessary state for a given campaign
async function loadCampaignState(campaignName) {
    const campaignPath = path.join(CAMPAIGNS_DIR, campaignName);

    // Load database
    const dbPath = path.join(campaignPath, "events.db");
    const db = new sqlite3.Database(dbPath);

    // Load vector index
    const vectorIndexPath = path.join(campaignPath, "vector_index");
    const vectorIndex = new LocalIndex(vectorIndexPath);

    // Load Git
    const git = simpleGit(campaignPath);
    
    // Load memory cards (assuming they are also per-campaign)
    const memoryJsonPath = path.join(campaignPath, "memory_cards.json");
    let memoryCards = [];
    try {
        const memoryRaw = await fs.promises.readFile(memoryJsonPath, "utf-8");
        memoryCards = JSON.parse(memoryRaw);
    } catch {
        // file doesn't exist, which is fine
    }

    // Return a state object for this specific campaign
return {
    campaignName,
    campaignPath,
    db,
    vectorIndex,
    git,
    memoryCards,
    lastSummary: "", // This is now generated from chat history
    lastSummaryTurn: 0,
};
}


// --- Endpoint to list all campaigns ---
app.get('/api/campaigns', async (req, res) => {
    await ensureCampaignsDir();
    try {
        const files = await fs.promises.readdir(CAMPAIGNS_DIR); // Use promises version
        const campaigns = [];
        for (const file of files) {
            // CORRECTED LINE: Use fs.promises.stat
            const stat = await fs.promises.stat(path.join(CAMPAIGNS_DIR, file));
            if (stat.isDirectory()) {
                campaigns.push(file);
            }
        }
        res.json(campaigns.reverse());
    } catch (error) {
        console.error("❌ Error listing campaigns:", error); // Added for better debugging
        res.status(500).json({ error: 'Could not list campaigns.' });
    }
});

// --- Endpoint to start/load a campaign ---
app.post('/api/campaigns/start', async (req, res) => {
    const { campaignName } = req.body;
    if (!campaignName) return res.status(400).json({ error: 'Campaign name is required.' });

    const campaignPath = path.join(CAMPAIGNS_DIR, campaignName);
    const historyPath = path.join(campaignPath, 'chat_history.json');
    
    // --- ADD THIS LINE BACK ---
    const storyFilePath = path.join(campaignPath, "story.docx"); 
    // -------------------------

    try {
        if (!fs.existsSync(campaignPath)) {
            await fs.promises.mkdir(campaignPath, { recursive: true });

            // Create story.docx
            const newDoc = new Document({ sections: [{ children: [new Paragraph({ children: [new TextRun("The story begins...")] })] }] });
            const buffer = await Packer.toBuffer(newDoc);
            // This line will now work correctly
            await fs.promises.writeFile(storyFilePath, buffer); 

            // The rest of your function remains the same...
            const initialHistory = [{ role: 'system', content: 'You are a D&D narrator.' }];
            await fs.promises.writeFile(historyPath, JSON.stringify(initialHistory, null, 2));
            await fs.promises.writeFile(path.join(campaignPath, 'memory_cards.json'), '[]', 'utf8');
            
            const dbPath = path.join(campaignPath, "events.db");
            const db = new sqlite3.Database(dbPath);
            db.run(`CREATE TABLE IF NOT EXISTS events (turn INTEGER PRIMARY KEY, type TEXT, summary TEXT, actors TEXT, location TEXT, items TEXT)`);
            db.close();
            
            const vectorIndexPath = path.join(campaignPath, "vector_index");
            const vectorIndex = new LocalIndex(vectorIndexPath);
            await vectorIndex.createIndex();
        }

        const historyData = await fs.promises.readFile(historyPath, 'utf8');
        res.json(JSON.parse(historyData));
    } catch (error) {
        console.error("❌ Error starting campaign:", error.message);
        res.status(500).json({ error: 'Could not start or create campaign.' });
    }
});

app.post('/api/inject-story', async (req, res) => {
    const { campaignName, title, description } = req.body;
    if (!campaignName || !title || !description) {
        return res.status(400).json({ error: 'Campaign, title, and description are required.' });
    }

    let campaignState;
    try {
        campaignState = await loadCampaignState(campaignName);
        console.log(`📝 Analyzing text to extract granular facts...`);

        const summaryRes = await client.post("/chat/completions", {
            model: "gpt-4.1",
            response_format: { type: "json_object" },
            messages: [
                { role: "system", content: `You are a data extraction bot. Analyze the provided text and break it down into multiple, distinct, and specific facts. Return a single JSON object with a key "facts" containing a list of objects. Each object must have a "title" (a short, unique category) and a "description" (a concise, one-sentence fact).`},
                { role: "user", content: description }
            ],
            max_tokens: 1000,
        });

        const { facts } = JSON.parse(summaryRes.data.choices[0].message.content);

        if (facts && facts.length > 0) {
            console.log(`🧠 Found ${facts.length} new facts.`);
            for (const fact of facts) {
                const existingCardIndex = campaignState.memoryCards.findIndex(c => c.title === fact.title);
                if (existingCardIndex !== -1) {
                    campaignState.memoryCards[existingCardIndex] = fact;
                } else {
                    campaignState.memoryCards.push(fact);
                }
                const cardText = `${fact.title}: ${fact.description}`;
                const cardVector = await getEmbedding(cardText);
                if (cardVector) await campaignState.vectorIndex.upsertItem({ id: fact.title, vector: cardVector, metadata: { text: cardText, type: 'memory_card' } });
            }
            const memoryJsonPath = path.join(campaignState.campaignPath, "memory_cards.json");
            await fs.promises.writeFile(memoryJsonPath, JSON.stringify(campaignState.memoryCards, null, 2));
            console.log('✅ Dynamic memory cards updated.');
        }

        campaignState.db.close();
        res.status(200).json({ message: "Memory added successfully." });

    } catch (error) {
        console.error("❌ Error in /api/inject-story endpoint:", error);
        if (campaignState && campaignState.db) campaignState.db.close();
        res.status(500).json({ error: 'A critical error occurred.' });
    }
});

app.post('/api/inject-docx', upload.single('document'), async (req, res) => {
    const { campaignName, title } = req.body;
    const file = req.file;
    if (!campaignName || !title || !file) {
        return res.status(400).json({ error: 'Campaign, title, and a DOCX file are required.' });
    }

    let campaignState;
    try {
        campaignState = await loadCampaignState(campaignName);
        const documentText = await readDocxText(file.path);
        if (!documentText) return res.status(400).json({ error: 'Could not read text from the document.' });
        
        console.log(`📝 Analyzing document to extract granular facts...`);
        const summaryRes = await client.post("/chat/completions", {
            model: "gpt-4.1",
            response_format: { type: "json_object" },
            messages: [
                { role: "system", content: `You are a data extraction bot. Analyze the provided text and break it down into multiple, distinct, and specific facts. Return a single JSON object with a key "facts" containing a list of objects. Each object must have a "title" (a short, unique category) and a "description" (a concise, one-sentence fact).` },
                { role: "user", content: documentText }
            ],
            max_tokens: 1000,
        });

        const { facts } = JSON.parse(summaryRes.data.choices[0].message.content);
        
        if (facts && facts.length > 0) {
            console.log(`🧠 Found ${facts.length} new facts.`);
            for (const fact of facts) {
                const existingCardIndex = campaignState.memoryCards.findIndex(c => c.title === fact.title);
                if (existingCardIndex !== -1) {
                    campaignState.memoryCards[existingCardIndex] = fact;
                } else {
                    campaignState.memoryCards.push(fact);
                }
                const cardText = `${fact.title}: ${fact.description}`;
                const cardVector = await getEmbedding(cardText);
                if (cardVector) await campaignState.vectorIndex.upsertItem({ id: fact.title, vector: cardVector, metadata: { text: cardText, type: 'memory_card' } });
            }
            const memoryJsonPath = path.join(campaignState.campaignPath, "memory_cards.json");
            await fs.promises.writeFile(memoryJsonPath, JSON.stringify(campaignState.memoryCards, null, 2));
            console.log('✅ Dynamic memory cards updated.');
        }

        campaignState.db.close();
        await fs.promises.unlink(file.path);
        res.status(200).json({ message: "Document injected successfully." });

    } catch (error) {
        console.error("❌ Error in /api/inject-docx endpoint:", error);
        if (campaignState && campaignState.db) campaignState.db.close();
        if (file) await fs.promises.unlink(file.path);
        res.status(500).json({ error: 'A critical error occurred.' });
    }
});


// --- The single, correct chat endpoint ---
// Replace the existing /api/chat endpoint with this new, smarter version

// Replace the existing /api/chat endpoint with this new, smarter version
app.post('/api/chat', async (req, res) => {
    const { message, chatHistory, campaignName, responseLength } = req.body;
    if (!message || !chatHistory || !campaignName) {
        return res.status(400).json({ error: 'Message, history, and campaign name are required.' });
    }

    let campaignState; // Declare campaignState outside try block for finally or catch access

    try {
        campaignState = await loadCampaignState(campaignName);
        
        const inputType = detectInputType(message);
        let enhancedInput;

        if (inputType === 'action') {
            enhancedInput = PREMIUM_MODE ? await rewritePlayerInput(message) : message;
        } else {
            enhancedInput = message;
        }
        
        const reply = await askGPT(message, enhancedInput, chatHistory, campaignState, responseLength);
        
        const updatedHistory = [
            ...chatHistory, 
            { role: 'narrative', content: enhancedInput }, 
            { role: 'assistant', content: reply }
        ];

        const historyPath = path.join(campaignState.campaignPath, 'chat_history.json');
        await fs.promises.writeFile(historyPath, JSON.stringify(updatedHistory, null, 2));

        await regenerateStoryFile(updatedHistory, campaignState.campaignPath);

        const turnCounter = Math.floor(updatedHistory.length / 2);
        await extractAndStoreEvent(turnCounter, message, reply, campaignState);
        await updateAndExtractFacts(reply, campaignState);

        campaignState.db.close(); // Close the database connection for this request
        console.log(`[${new Date().toISOString()}] Server sending response for /api/chat.`);
        // --- THIS IS THE CRUCIAL MISSING LINE THAT NEEDS TO BE ADDED ---
        res.json({ reply, updatedHistory }); // Send both the reply and the updated history
        // ------------------------------------------------------------------

    } catch (error) {
        console.error("❌ Error in /api/chat endpoint:", error);
        res.status(500).json({ error: 'A critical error occurred.' });
        if (campaignState && campaignState.db) {
            campaignState.db.close(); // Ensure DB connection is closed on error too
        }
    }
});

app.post('/api/retry', async (req, res) => {
    const { chatHistory, campaignName, responseLength } = req.body;
    if (!chatHistory || !campaignName) return res.status(400).json({ error: 'History and campaign name are required.' });
    
    try {
        const campaignState = await loadCampaignState(campaignName);

        // This part is correct: it finds the right history to work with
        const historyForRetry = chatHistory.slice(0, -2);
        const lastNarrativeTurn = chatHistory.findLast(msg => msg.role === 'narrative');
        if (!lastNarrativeTurn) return res.status(400).json({ error: 'Cannot retry without a previous player action.' });

        const originalMessage = lastNarrativeTurn.content;
        const enhancedInput = lastNarrativeTurn.content;

        // This part is also correct: it gets a new reply
        const newReply = await askGPT(originalMessage, enhancedInput, historyForRetry, campaignState, responseLength);

        const newHistory = [...historyForRetry, { role: 'narrative', content: enhancedInput }, { role: 'assistant', content: newReply }];

        // --- THIS IS THE FIX ---
        
        // 1. Save the new, correct history file
        await fs.promises.writeFile(path.join(campaignState.campaignPath, 'chat_history.json'), JSON.stringify(newHistory, null, 2));
        
        // 2. Regenerate the Word doc from the new history
        await regenerateStoryFile(newHistory, campaignState.campaignPath);

        // 3. Correctly update the long-term memory
        const turnCounter = Math.floor(newHistory.length / 2);
        // First, delete the old, incorrect event from the database
        campaignState.db.run(`DELETE FROM events WHERE turn = ?`, [turnCounter]);
        // Now, create a new event for the new, retried response
        await extractAndStoreEvent(turnCounter, originalMessage, newReply, campaignState);
        
        // 4. Clean up and send the response ONCE
        campaignState.db.close();
        res.json({ reply: newReply, updatedHistory: newHistory });

    } catch (error) {
        console.error("❌ Error in /api/retry endpoint:", error);
        res.status(500).json({ error: 'A critical error occurred.' });
    }
});

// --- Endpoint for downloading the story file ---
app.get('/api/download-story', (req, res) => {
    const { campaignName } = req.query; // Pass campaign name as a query parameter
    if (!campaignName) return res.status(400).json({ error: 'Campaign name is required.' });

    const storyFilePath = path.join(CAMPAIGNS_DIR, campaignName, "story.docx");
    if (fs.existsSync(storyFilePath)) {
        res.download(storyFilePath, `${campaignName}-story.docx`);
    } else {
        res.status(404).json({ error: 'Story file not found.' });
    }
});

app.post('/api/undo', async (req, res) => {
    const { campaignName } = req.body;
    if (!campaignName) return res.status(400).json({ error: 'Campaign name is required.' });

    const campaignPath = path.join(CAMPAIGNS_DIR, campaignName);
    const historyPath = path.join(campaignPath, 'chat_history.json');
    
    try {
        const campaignState = await loadCampaignState(campaignName);
        let history = JSON.parse(await fs.promises.readFile(historyPath, 'utf8'));

        if (history.length >= 3) { // A turn is a narrative and assistant message
            const lastTurnNumber = Math.floor((history.length - 1) / 2);

            // --- THIS IS THE FIX ---
            // Delete the last event from the database to match the undo action
            campaignState.db.run(`DELETE FROM events WHERE turn = ?`, [lastTurnNumber], (err) => {
                if (err) console.error("❌ DB Delete Error on Undo:", err.message);
                else console.log(`🧠 Deleted event for undone Turn ${lastTurnNumber}.`);
            });
            // --------------------

            history.pop(); // remove assistant
            history.pop(); // remove narrative
        }

        await fs.promises.writeFile(historyPath, JSON.stringify(history, null, 2));
        await regenerateStoryFile(history, campaignPath);
        
        campaignState.db.close(); // Also close the DB connection
        res.json(history);

    } catch (error) {
        console.error("❌ Error in /api/undo endpoint:", error);
        res.status(500).json({ error: 'A critical error occurred.' });
    }
});

// ======================================================================
// 6. START THE SERVER
// ======================================================================
app.listen(PORT, async () => {
    await ensureCampaignsDir(); // Make sure the main folder exists on startup
    console.log(`✅ Server is running at http://localhost:${PORT}`);
});