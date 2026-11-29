const express = require('express');
const authenticateUser = require('../middleware/auth.middleware');

const router = express.Router();
const MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';

const lessonSchema = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    introduction: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          instruction: { type: 'string' },
          practice: { type: 'string' }
        },
        required: ['title', 'instruction', 'practice'],
        additionalProperties: false
      }
    }
  },
  required: ['title', 'introduction', 'steps'],
  additionalProperties: false
};

const singingFeedbackSchema = {
  type: 'object',
  properties: {
    headline: { type: 'string' },
    accuracySummary: { type: 'string' },
    whatWentWell: { type: 'string' },
    improveNext: { type: 'string' },
    nextExercise: { type: 'string' }
  },
  required: ['headline', 'accuracySummary', 'whatWentWell', 'improveNext', 'nextExercise'],
  additionalProperties: false
};

function cleanText(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback;
  return value.replace(/\u0000/g, '').trim().slice(0, maxLength) || fallback;
}

async function generateStructuredJson({ schemaName, schema, systemPrompt, userPrompt }) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    const error = new Error('GROQ_API_KEY is not configured.');
    error.statusCode = 503;
    throw error;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);

  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.35,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        response_format: {
          type: 'json_schema',
          json_schema: { name: schemaName, strict: true, schema }
        }
      })
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('Groq music request failed:', response.status, payload?.error?.message || 'Unknown provider error');
      const error = new Error('The AI music tutor could not complete this request.');
      error.statusCode = response.status === 429 ? 429 : 502;
      throw error;
    }

    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      const error = new Error('The AI music tutor returned an empty response.');
      error.statusCode = 502;
      throw error;
    }
    return JSON.parse(content);
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error('The AI music request timed out. Please try again.');
      timeoutError.statusCode = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function sendError(res, error, fallback) {
  console.error('Music API error:', error.message || error);
  const status = Number(error.statusCode) || 502;
  const message = status === 503
    ? 'AI music service is not configured. Check GROQ_API_KEY on the backend.'
    : status === 429
      ? 'The AI service is busy. Please wait a moment and try again.'
      : status === 504
        ? 'The AI request took too long. Please try again.'
        : fallback;
  return res.status(status >= 400 && status <= 599 ? status : 502).json({ message });
}

router.post('/lesson', authenticateUser, async (req, res) => {
  try {
    const instrument = req.body?.instrument;
    const level = ['beginner', 'intermediate'].includes(req.body?.level)
      ? req.body.level
      : 'beginner';
    const goal = cleanText(req.body?.goal, 500, 'Teach music fundamentals in a friendly beginner lesson.');

    if (!['piano', 'singing'].includes(instrument)) {
      return res.status(400).json({ message: 'Choose piano or singing to create a lesson.' });
    }

    const instrumentGuidance = instrument === 'piano'
      ? 'Teach beginner piano/keyboard. Explain note names, octaves, white and black keys, simple scales, rhythm and hand comfort. Use note names such as C4, D4 and E4. Do not use copyrighted song melodies; create original practice patterns. Do not assume the user owns a physical instrument: the app provides a mouse-click virtual keyboard.'
      : 'Teach beginner Indian vocal practice. Explain Sa Re Ga Ma Pa Dha Ni Sa using a comfortable tonic, gentle reference-note matching, relaxed posture and short practice intervals. Do not claim to assess vocal health or diagnose any issue. Remind the learner not to strain or force high notes.';

    const lesson = await generateStructuredJson({
      schemaName: 'music_learning_lesson',
      schema: lessonSchema,
      systemPrompt: `You are a patient, encouraging music teacher. Create a concise, practical lesson for a learner at ${level} level. ${instrumentGuidance} Use simple language and actionable exercises. Return four to six steps.`,
      userPrompt: `Instrument: ${instrument}. Level: ${level}. Learning goal: ${goal}. Create a progressive lesson from a very easy first step to a short practice activity. Keep each instruction and practice cue suitable for a beginner reading on a phone.`
    });

    const rawSteps = Array.isArray(lesson.steps) ? lesson.steps : [];
    if (rawSteps.length < 4) {
      const invalidLesson = new Error('The generated lesson did not contain enough steps.');
      invalidLesson.statusCode = 502;
      throw invalidLesson;
    }

    return res.json({
      title: cleanText(lesson.title, 100, instrument === 'piano' ? 'Your first piano lesson' : 'Your first singing lesson'),
      introduction: cleanText(lesson.introduction, 320, 'Let us learn one small musical idea at a time.'),
      steps: rawSteps.slice(0, 6).map((step, index) => ({
        title: cleanText(step?.title, 90, `Step ${index + 1}`),
        instruction: cleanText(step?.instruction, 500, 'Take your time and practise gently.'),
        practice: cleanText(step?.practice, 300, 'Repeat this step slowly a few times.')
      }))
    });
  } catch (error) {
    return sendError(res, error, 'Could not create your music lesson. Please try again.');
  }
});

router.post('/singing-feedback', authenticateUser, async (req, res) => {
  try {
    const tonic = cleanText(req.body?.tonic, 4, 'C');
    const targetSwara = cleanText(req.body?.targetSwara, 12, 'Sa');
    const samples = Math.max(0, Math.min(100000, Number(req.body?.samples) || 0));
    const matchedSamples = Math.max(0, Math.min(samples, Number(req.body?.matchedSamples) || 0));
    const accuracyPercent = Math.max(0, Math.min(100, Number(req.body?.accuracyPercent) || 0));
    const averageCentsOff = Math.max(0, Math.min(1200, Number(req.body?.averageCentsOff) || 0));

    if (!['C', 'D', 'E', 'F', 'G', 'A', 'B'].includes(tonic)) {
      return res.status(400).json({ message: 'Choose a supported starting Sa note.' });
    }
    if (!['Sa', 'Re', 'Ga', 'Ma', 'Pa', 'Dha', 'Ni', "Sa’"].includes(targetSwara)) {
      return res.status(400).json({ message: 'Choose a valid swara.' });
    }
    if (samples < 1) {
      return res.status(400).json({ message: 'Sing a few clear notes before asking for feedback.' });
    }

    const feedback = await generateStructuredJson({
      schemaName: 'singing_practice_feedback',
      schema: singingFeedbackSchema,
      systemPrompt: 'You are a kind beginner singing coach. Give encouraging, specific, non-medical feedback. The provided measurements come from a simple browser pitch detector and are approximate. They only show how close detected pitch samples were to the selected reference note; they do not measure tone quality, rhythm, breath support, technique or vocal health. Never overstate what the measurements prove. Suggest gentle practice and remind the learner not to strain.',
      userPrompt: `The learner practised ${targetSwara} with starting tonic ${tonic}. The browser detected ${samples} pitch samples; ${matchedSamples} were within 50 cents of the target. Approximate pitch-match rate: ${accuracyPercent}%. Mean absolute pitch difference: ${averageCentsOff} cents. Give a short, kind summary, one thing they did well, one thing to improve and one gentle next exercise. If accuracy is low, suggest checking the reference note, reducing background noise and trying a comfortable octave.`
    });

    return res.json({
      headline: cleanText(feedback.headline, 120, 'Nice effort — keep practising!'),
      accuracySummary: cleanText(feedback.accuracySummary, 350, `Your pitch-match samples were ${accuracyPercent}% in tune.`),
      whatWentWell: cleanText(feedback.whatWentWell, 350, 'You took time to practise and listen.'),
      improveNext: cleanText(feedback.improveNext, 350, 'Try matching the reference note slowly.'),
      nextExercise: cleanText(feedback.nextExercise, 350, 'Repeat the selected swara gently three times.')
    });
  } catch (error) {
    return sendError(res, error, 'Could not create singing feedback. Please try again.');
  }
});

module.exports = router;
