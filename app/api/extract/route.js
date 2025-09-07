export const runtime = 'edge';

/** ---- Config you can tweak ---- **/
const MODEL = 'gemini-2.5-flash';
const MAX_TEXT_LEN = 8000;               // cap selection size to protect costs
const REQUIRE_BEARER = !!process.env.EXTENSION_TOKEN; // optional auth

/** ---- Small utils ---- **/
function withCORS(res) {
  res.headers.set('Access-Control-Allow-Origin', '*');
  res.headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.headers.set('Access-Control-Allow-Headers', 'content-type, authorization');
  return res;
}
function json(status, data) {
  return withCORS(new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' }
  }));
}
function toISODate(isoOrNull) {
  // Returns YYYY-MM-DD derived from provided ISO string (or "now" if invalid/missing)
  const d = isoOrNull ? new Date(isoOrNull) : new Date();
  const isValid = !isNaN(d.getTime());
  const df = (isValid ? d : new Date()).toISOString().slice(0, 10);
  return df;
}
function sanitizeTZ(tz) {
  // Basic allowlist check; fallback to UTC if weird
  if (typeof tz !== 'string' || tz.length > 64) return 'UTC';
  // Disallow obvious junk
  if (/[\n\r<>]/.test(tz)) return 'UTC';
  return tz || 'UTC';
}

/** ---- CORS preflight ---- **/
export async function OPTIONS() {
  return withCORS(new Response(null, { status: 204 }));
}

export async function POST(req) {
  try {
    const { text, tz, now } = await req.json().catch(() => ({}));
    if (!text) {
      return withCORS(new Response(JSON.stringify({ error: 'Missing "text"' }), {
        status: 400, headers: { 'content-type': 'application/json' }
      }));
    }

    const todayISODate = toISODate(now);
    const clientTZ = sanitizeTZ(tz);

    const systemText = `
You extract calendar events and output ONLY JSON with exactly these keys:
{"title":"","description":"","location":"","allDay":false,"start":"","end":"","recurrenceRRule":""}
Rules:
- Use RFC3339 timestamps WITH numeric UTC offset for "start"/"end".
- Interpret relative dates/times in timezone: ${clientTZ}. "Today" is ${todayISODate}.
- If date-only → allDay=true; set "start" = YYYY-MM-DD; make "end" the same day.
- If only a start time is provided, assume the event for an hour. If a time range is provided, set both "start" and "end" for a single occurrence.
- Recurrence: encode repetition ONLY in "recurrenceRRule" as a valid RFC5545 RRULE. Do not misuse the top-level "end" as the series end.
- Recurrence MUST include a finite end boundary: include either UNTIL or COUNT. Prefer UNTIL when the text specifies an end date ("until", "through", "ending", a date range) or a natural bound (e.g., "this month", "this year"). Use COUNT when the text specifies a number of occurrences (e.g., "for 10 weeks").
- If the text provides no end boundary, still avoid infinite recurrences: include a reasonable COUNT default (COUNT=10).
- RRULE formatting:
  - If DTSTART is date-time, use UNTIL in UTC in the form YYYYMMDDThhmmssZ (e.g., 20251021T235959Z).
  - If DTSTART is all-day (date-only), use date-only UNTIL in the form YYYYMMDD (inclusive).
- No extra fields, no prose.

Examples:
Input: "Team sync every Monday 3-3:30pm until Oct 21, 2025 at HQ"
Output:
{"title":"Team sync","description":"","location":"HQ","allDay":false,
 "start":"2025-10-20T15:00:00-07:00",
 "end":"2025-10-20T15:30:00-07:00",
 "recurrenceRRule":"FREQ=WEEKLY;BYDAY=MO;UNTIL=20251021T235959Z"}

Input: "Pay rent on the 1st of every month for 12 months"
Output:
{"title":"Rent","description":"","location":"","allDay":true,
 "start":"2025-01-01",
 "end":"",
 "recurrenceRRule":"FREQ=MONTHLY;BYMONTHDAY=1;COUNT=12"}`;

    const body = {
      contents: [{ role: 'user', parts: [{ text: `Text:\n"""${text}"""` }] }],
      systemInstruction: { parts: [{ text: systemText }] },
      generationConfig: {
        temperature: 0,
        response_mime_type: 'application/json',
        response_schema: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' },
            description: { type: 'STRING' },
            location: { type: 'STRING' },
            allDay: { type: 'BOOLEAN' },
            start: { type: 'STRING' },
            end: { type: 'STRING' },
            recurrenceRRule: { type: 'STRING' }
          },
          required: ['title','description','location','allDay','start','end','recurrenceRRule']
        }
      }
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent`;
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': process.env.GEMINI_API_KEY
      },
      body: JSON.stringify(body)
    });

    if (!r.ok) {
      const err = await r.text();
      return withCORS(new Response(err, { status: r.status }));
    }

    const data = await r.json();

    // 👉 Extract the clean JSON string
    const textPart = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const parsed = JSON.parse(textPart);

    // 👉 Return *just* the event object
    return withCORS(new Response(JSON.stringify(parsed), {
      headers: { 'content-type': 'application/json' }
    }));
  } catch (e) {
    return withCORS(new Response(JSON.stringify({ error: String(e) }), {
      status: 500, headers: { 'content-type': 'application/json' }
    }));
  }
}
