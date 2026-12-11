// Reads one waybill image with Google Gemini (Interactions API of @google/genai) and returns strict JSON.
// Request shape follows the SDK's own README and type definitions (@google/genai 3.9).
import { GoogleGenAI } from '@google/genai';

export const isGeminiModel = (model) => /^gemini-/i.test(String(model || ''));

let client;
function getGeminiClient() {
  if (!process.env.GEMINI_API_KEY) {
    throw Object.assign(new Error('GEMINI_API_KEY is not set. Add your Gemini API key to .env.'), { status: 500 });
  }
  client ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return client;
}

// Gemini's JSON-schema support lists `anyOf` but not type arrays, so ["number","null"] becomes anyOf.
export function toGeminiSchema(node) {
  if (Array.isArray(node)) return node.map(toGeminiSchema);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = toGeminiSchema(v);
  if (Array.isArray(out.type)) {
    const types = out.type;
    delete out.type;
    return { ...out, anyOf: types.map((t) => ({ type: t })) };
  }
  return out;
}

// Claude-style effort -> Gemini thinking level. gemini-3.8-flash supports low, medium and high
// (its model page, Dec 2026); "minimal" returns an error, so it is never sent.
const THINKING = { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' };

/** Turn SDK/HTTP errors into a short message for the UI. */
function friendly(err) {
  const s = Number(err?.status);
  if (s === 401 || s === 403) return Object.assign(new Error('The Gemini API key was rejected. Check GEMINI_API_KEY in .env.'), { status: 500 });
  if (s === 429) return Object.assign(new Error('Gemini rate limit or quota reached (the free tier has daily limits). Wait and re-run.'), { status: 429 });
  if (s === 404) return Object.assign(new Error(`Gemini model not found. Check GEMINI model name in .env: ${err.message}`), { status: 400 });
  if (s >= 400 && s < 500) return Object.assign(new Error(`Gemini rejected the request: ${err.message}`), { status: 400 });
  if (s >= 500) return Object.assign(new Error(`Gemini API error: ${err.message}`), { status: 502 });
  if (err?.status) return err;
  return Object.assign(new Error(`Could not reach the Gemini API: ${err?.message || err}`), { status: 502 });
}

/**
 * One Gemini call. Returns { extraction, model, usage } with usage in the same shape as Claude's
 * (input_tokens, cache_read_input_tokens, output_tokens) so cost tracking works the same way.
 * `ai` can be passed in tests.
 */
export async function readWithGemini(imageBuffer, mediaType, { model, effort, system, schema, ai = undefined }) {
  const params = {
    model,
    system_instruction: system,
    input: [
      { type: 'image', data: imageBuffer.toString('base64'), mime_type: mediaType },
      { type: 'text', text: 'Transcribe this waybill into the JSON format.' },
    ],
    response_format: { type: 'text', mime_type: 'application/json', schema: toGeminiSchema(schema) },
    generation_config: { max_output_tokens: 16000, thinking_level: THINKING[effort] || 'low' },
    store: false, // don't keep the photo or answer on Google's side
  };
  const gemini = ai || getGeminiClient(); // a missing key is reported as-is, not as an API error
  let interaction;
  try {
    interaction = await gemini.interactions.create(params);
  } catch (err) {
    throw friendly(err);
  }

  const u = interaction?.usage || {};
  const cached = u.total_cached_tokens || 0;
  const usage = {
    input_tokens: Math.max(0, (u.total_input_tokens || 0) - cached),
    cache_read_input_tokens: cached,
    // Thinking is billed as output, so it is counted here.
    output_tokens: (u.total_output_tokens || 0) + (u.total_thought_tokens || 0),
  };
  const meta = { usage, model };

  if (interaction?.status && interaction.status !== 'completed') {
    const why = interaction.status === 'incomplete' ? 'The response was cut off.' : `Gemini stopped with status "${interaction.status}".`;
    throw Object.assign(new Error(`${why} Try re-running this image.`), { status: 502, ...meta });
  }
  let extraction;
  try {
    extraction = JSON.parse(interaction.output_text || '');
  } catch {
    throw Object.assign(new Error('Gemini did not return valid JSON. Try re-running this image.'), { status: 502, ...meta });
  }
  return { extraction, model, usage };
}
