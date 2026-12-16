import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const ENV_PATH = path.resolve(process.cwd(), '.env');

const PROVIDERS = [
  { id: 'gemini', label: 'Google Gemini (Recommended — enables Gemini Live audio/screen)', envKey: 'GEMINI_API_KEY', defaultModel: 'gemini-4-hydrogen' },
  { id: 'openai', label: 'OpenAI (GPT-4o / GPT-4o-mini)', envKey: 'OPENAI_API_KEY', defaultModel: 'gpt-4o-mini' },
  { id: 'anthropic', label: 'Anthropic Claude', envKey: 'ANTHROPIC_API_KEY', defaultModel: 'claude-sonnet-4-20250514' },
  { id: 'openrouter', label: 'OpenRouter (Multi-model API)', envKey: 'OPENROUTER_API_KEY', defaultModel: 'google/gemini-2.5-flash' },
  { id: 'groq', label: 'Groq (Ultra-fast Llama / Mixtral)', envKey: 'GROQ_API_KEY', defaultModel: 'llama-3.3-70b-versatile' },
  { id: 'ollama', label: 'Local Ollama (No API key needed)', envKey: 'AI_BASE_URL', defaultModel: 'llama3.2', defaultBaseUrl: 'http://localhost:11434/v1' },
  { id: 'custom', label: 'Custom OpenAI-Compatible Endpoint', envKey: 'OPENAI_API_KEY', defaultModel: 'gpt-4o-mini' },
];

function parseExistingEnv(raw) {
  const map = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    map.set(key, val);
  }
  return map;
}

async function main() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log('\n=== J.A.R.V.I.S. Local Computer Setup ===\n');
    console.log('Choose your AI provider:');
    PROVIDERS.forEach((p, idx) => {
      console.log(`  ${idx + 1}. ${p.label}`);
    });

    const choiceRaw = await rl.question('\nEnter number (1-7) [1]: ');
    const idx = Math.max(0, Math.min(PROVIDERS.length - 1, (Number(choiceRaw.trim()) || 1) - 1));
    const chosen = PROVIDERS[idx];

    const envMap = fs.existsSync(ENV_PATH)
      ? parseExistingEnv(fs.readFileSync(ENV_PATH, 'utf8'))
      : new Map();

    if (chosen.id === 'ollama') {
      const baseUrl = (await rl.question(`Ollama OpenAI URL [${chosen.defaultBaseUrl}]: `)).trim() || chosen.defaultBaseUrl;
      const model = (await rl.question(`Ollama model name [${chosen.defaultModel}]: `)).trim() || chosen.defaultModel;
      envMap.set('AI_PROVIDER', 'ollama');
      envMap.set('AI_BASE_URL', baseUrl);
      envMap.set('AI_MODEL', model);
    } else if (chosen.id === 'custom') {
      const baseUrl = (await rl.question('Custom Base URL (e.g. http://localhost:1234/v1): ')).trim();
      const apiKey = (await rl.question('API Key (or leave blank if local): ')).trim();
      const model = (await rl.question(`Model name [${chosen.defaultModel}]: `)).trim() || chosen.defaultModel;
      envMap.set('AI_PROVIDER', 'openai');
      if (baseUrl) envMap.set('AI_BASE_URL', baseUrl);
      if (apiKey) envMap.set('OPENAI_API_KEY', apiKey);
      envMap.set('AI_MODEL', model);
    } else {
      const apiKey = (await rl.question(`Paste your ${chosen.envKey}: `)).trim();
      if (!apiKey) {
        console.error('\nNo key entered. Exiting without modifying .env.');
        process.exitCode = 1;
        return;
      }
      envMap.set('AI_PROVIDER', chosen.id);
      envMap.set(chosen.envKey, apiKey);
      const model = (await rl.question(`Model override (press Enter for ${chosen.defaultModel}): `)).trim();
      if (model) {
        envMap.set('AI_MODEL', model);
      } else {
        envMap.delete('AI_MODEL');
      }
    }

    if (!envMap.has('APP_URL')) {
      envMap.set('APP_URL', 'http://localhost:3000');
    }

    const lines = [];
    for (const [k, v] of envMap.entries()) {
      lines.push(`${k}="${v.replace(/"/g, '\\"')}"`);
    }
    fs.writeFileSync(ENV_PATH, `${lines.join('\n')}\n`, 'utf8');

    console.log('\nSaved configuration to .env successfully.');
    console.log('Start J.A.R.V.I.S. anytime with: npm run dev');
    console.log('Then open http://localhost:3000 (and click "Install App" to pin it as a computer app).\n');
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('Setup failed:', err);
  process.exit(1);
});
