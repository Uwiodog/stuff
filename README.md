# AI Dungeon Master (D&D campaign assistant)

A web app where an AI runs your D&D campaign. It uses **your own Qwen model on
RunPod** (through your private SSH tunnel) instead of OpenAI, and remembers the
campaign with the **OFF AXIS 3-tier memory**.

## Run it

1. Start your RunPod pod and run `bash /workspace/start.sh` on it (if it isn't running yet).
2. Double-click **`AI_DM_RUN.bat`**. It:
   - opens the SSH tunnel to the model in its own window (keep that window open),
   - installs the packages the first time,
   - starts the app and opens http://127.0.0.1:3000.

The first time, `.env` needs your KoboldCpp API key (see `.env.example`).

## How it remembers

| Tier | What | Where |
|---|---|---|
| 1 short-term | the last 8 turns, sent with every request | `chat_history.json` |
| 2 medium-term | a plot summary, merged every 5 turns | `state.json` |
| 3 long-term | one event per turn, searched every turn for related memories | `events.db` + `vector_index/` |
| memory cards | your character's appearance, inventory, status, abilities, location and companions (updated automatically), plus facts from documents you inject | `memory_cards.json` |

Everything lives in `campaigns/<name>/`. **Undo** and **retry** also remove the
memory of the removed turn. To see what a campaign remembers, open
`http://127.0.0.1:3000/api/campaigns/<name>/memory`.

Dice are rolled by the server (real random d20s) and handed to the model, and
each turn's rolls are printed in the server window.

## Settings (`.env`)

- `LLM_API_KEY`: your KoboldCpp key
- `LLM_BASE_URL`: default `http://127.0.0.1:5001/v1` (the tunnel)
- `REWRITE_PLAYER_INPUT=false`: skip turning your action into prose first (faster)

The app only listens on this computer (127.0.0.1). Don't expose it with ngrok:
it has no password, and it would give anyone your model.

`ruleEngine.js` is an old, unused experiment (LangChain + OpenAI); the app does not load it.
