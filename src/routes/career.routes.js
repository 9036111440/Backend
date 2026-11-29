const express = require('express');
const multer = require('multer');
const authenticateUser = require('../middleware/auth.middleware');

const router = express.Router();
const MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
const MAX_RESUME_BYTES = 5 * 1024 * 1024;
const MAX_RESUME_CHARS = 12000;
const MAX_JOB_DESCRIPTION_CHARS = 9000;

const ALLOWED_COMPANIES = new Set([
  'Infosys', 'TCS', 'Wipro', 'Cognizant (CTS)', 'LTIMindtree (LTM)', 'Capgemini'
]);
const ALLOWED_ROLES = new Set([
  'Software Developer', 'Frontend Developer', 'Java Developer', 'Python Developer',
  'QA / Manual Tester', 'Automation Tester', 'Data Analyst'
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_RESUME_BYTES, files: 1 },
  fileFilter: (_req, file, callback) => {
    const extension = String(file.originalname || '').toLowerCase().split('.').pop();
    if (extension === 'pdf' || extension === 'txt') {
      return callback(null, true);
    }
    return callback(new Error('Only PDF and TXT resumes are supported.'));
  }
});

function resumeUpload(req, res, next) {
  upload.single('resume')(req, res, error => {
    if (error) {
      return res.status(400).json({
        message: error.code === 'LIMIT_FILE_SIZE'
          ? 'Resume must be 5 MB or smaller.'
          : error.message || 'Could not upload the resume.'
      });
    }
    return next();
  });
}

function safeText(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback;
  return value.replace(/\u0000/g, '').trim().slice(0, maxLength) || fallback;
}

function normalizeHistory(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).map(item => ({
    question: safeText(item?.question, 800),
    answer: safeText(item?.answer, 3000, '[No answer submitted]')
  })).filter(item => item.question);
}

async function generateStructuredJson({ schemaName, schema, systemPrompt, userPrompt }) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    const error = new Error('GROQ_API_KEY is not configured.');
    error.statusCode = 503;
    throw error;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 55000);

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
          json_schema: {
            name: schemaName,
            strict: true,
            schema
          }
        }
      })
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('Groq career request failed:', response.status, payload?.error?.message || 'Unknown provider error');
      const error = new Error('The AI career service could not complete this request. Please try again.');
      error.statusCode = response.status === 429 ? 429 : 502;
      throw error;
    }

    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      const error = new Error('The AI career service returned an empty response.');
      error.statusCode = 502;
      throw error;
    }

    return JSON.parse(content);
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error('The AI request timed out. Please try again.');
      timeoutError.statusCode = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function sendRouteError(res, error, fallbackMessage) {
  console.error('Career API error:', error.message || error);
  const status = Number(error.statusCode) || 502;
  const message = status === 503
    ? 'AI career service is not configured. Check GROQ_API_KEY on the backend.'
    : status === 429
      ? 'The AI service is busy. Please wait a moment and try again.'
      : status === 504
        ? 'The AI request took too long. Please try again.'
        : fallbackMessage;
  return res.status(status >= 400 && status <= 599 ? status : 502).json({ message });
}

const interviewQuestionsSchema = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          topic: { type: 'string' },
          options: {
            type: 'object',
            properties: {
              A: { type: 'string' },
              B: { type: 'string' },
              C: { type: 'string' },
              D: { type: 'string' }
            },
            required: ['A', 'B', 'C', 'D'],
            additionalProperties: false
          },
          correctAnswer: { type: 'string', enum: ['A', 'B', 'C', 'D'] },
          explanation: { type: 'string' }
        },
        required: ['question', 'topic', 'options', 'correctAnswer', 'explanation'],
        additionalProperties: false
      }
    }
  },
  required: ['questions'],
  additionalProperties: false
};

const nextQuestionSchema = {
  type: 'object',
  properties: {
    question: { type: 'string' },
    focus: { type: 'string' }
  },
  required: ['question', 'focus'],
  additionalProperties: false
};

const evaluationSchema = {
  type: 'object',
  properties: {
    overallScore: { type: 'integer' },
    strengths: { type: 'array', items: { type: 'string' } },
    improvements: { type: 'array', items: { type: 'string' } },
    technicalFeedback: { type: 'string' },
    communicationFeedback: { type: 'string' },
    recommendation: {
      type: 'string',
      enum: ['Ready for more practice', 'Almost there', 'Keep practising']
    }
  },
  required: ['overallScore', 'strengths', 'improvements', 'technicalFeedback', 'communicationFeedback', 'recommendation'],
  additionalProperties: false
};

router.post('/interview-prep/questions', authenticateUser, async (req, res) => {
  try {
    const company = safeText(req.body?.company, 60);
    const role = safeText(req.body?.role, 80);
    const level = req.body?.level === 'intermediate' ? 'intermediate' : 'beginner';

    if (!ALLOWED_COMPANIES.has(company)) {
      return res.status(400).json({ message: 'Choose a supported company.' });
    }
    if (!ALLOWED_ROLES.has(role)) {
      return res.status(400).json({ message: 'Choose a supported fresher role.' });
    }

    const result = await generateStructuredJson({
      schemaName: 'entry_level_interview_mcqs',
      schema: interviewQuestionsSchema,
      systemPrompt: [
        'You are an experienced Indian campus-recruitment interview coach.',
        'Create realistic entry-level practice MCQs for fresh graduates.',
        'The questions are practice simulations, not official, leaked or guaranteed questions from a company.',
        'Return clear, unambiguous questions with exactly four plausible options and one correct answer.',
        'Cover a useful mix of role fundamentals, programming or testing basics, SQL, debugging, problem solving and workplace fundamentals where relevant.',
        'Use beginner-friendly wording for beginner level and moderately harder questions for intermediate level.',
        'Provide a short explanation that teaches the concept.',
        'Create exactly 10 questions.'
      ].join(' '),
      userPrompt: `Create exactly 10 MCQs for company-style practice. Company: ${company}. Fresher role: ${role}. Difficulty: ${level}. Use common entry-level topics suitable for this role. Do not claim that any question is an actual company question.`
    });

    if (!Array.isArray(result.questions) || result.questions.length !== 10) {
      return res.status(502).json({ message: 'The AI returned an incomplete practice set. Please try again.' });
    }

    const questions = result.questions.map(question => ({
      question: safeText(question.question, 500, 'Practice question'),
      topic: safeText(question.topic, 70, 'Fundamentals'),
      options: {
        A: safeText(question.options?.A, 250),
        B: safeText(question.options?.B, 250),
        C: safeText(question.options?.C, 250),
        D: safeText(question.options?.D, 250)
      },
      correctAnswer: ['A', 'B', 'C', 'D'].includes(question.correctAnswer) ? question.correctAnswer : 'A',
      explanation: safeText(question.explanation, 700)
    }));

    if (questions.some(question => !question.options.A || !question.options.B || !question.options.C || !question.options.D || !question.explanation)) {
      return res.status(502).json({ message: 'The AI returned an incomplete question. Please generate the set again.' });
    }

    return res.status(200).json({ questions, company, role });
  } catch (error) {
    return sendRouteError(res, error, 'Could not generate interview questions. Please try again.');
  }
});

async function extractResumeText(file) {
  const extension = String(file.originalname || '').toLowerCase().split('.').pop();
  if (extension === 'txt') {
    return file.buffer.toString('utf8');
  }
  if (extension !== 'pdf') {
    throw new Error('Only PDF and TXT resumes are supported.');
  }

  // Supports both pdf-parse v1 (function export) and v2 (PDFParse class export).
  const pdfParseModule = require('pdf-parse');
  if (typeof pdfParseModule === 'function') {
    const parsed = await pdfParseModule(file.buffer);
    return parsed?.text || '';
  }
  if (typeof pdfParseModule.default === 'function') {
    const parsed = await pdfParseModule.default(file.buffer);
    return parsed?.text || '';
  }
  if (typeof pdfParseModule.PDFParse === 'function') {
    const parser = new pdfParseModule.PDFParse({ data: file.buffer });
    try {
      const parsed = await parser.getText();
      return parsed?.text || '';
    } finally {
      if (typeof parser.destroy === 'function') await parser.destroy();
    }
  }
  throw new Error('The installed pdf-parse package version is not supported.');
}

router.post('/mock-interview/prepare', authenticateUser, resumeUpload, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'Upload a PDF or TXT resume to start the interview.' });
    }

    const jobDescription = safeText(req.body?.jobDescription, MAX_JOB_DESCRIPTION_CHARS);
    const company = safeText(req.body?.company, 60, 'General practice');
    const role = safeText(req.body?.role, 100, 'Software Developer');

    if (jobDescription.length < 40) {
      return res.status(400).json({ message: 'Please provide a job description with at least 40 characters.' });
    }

    let resumeText = await extractResumeText(req.file);
    resumeText = safeText(resumeText, MAX_RESUME_CHARS);
    if (resumeText.length < 40) {
      return res.status(400).json({ message: 'We could not read enough text from this resume. Try a text-based PDF or TXT file.' });
    }

    // Resume text is returned to the signed-in client for this session only; it is not stored in MongoDB.
    return res.status(200).json({
      resumeText,
      firstQuestion: 'Tell me about yourself. Please introduce yourself and briefly connect your background, skills and interests to this role.'
    });
  } catch (error) {
    return sendRouteError(res, error, 'Could not read this resume. Please upload a text-based PDF or TXT file.');
  }
});

router.post('/mock-interview/next-question', authenticateUser, async (req, res) => {
  try {
    const resumeText = safeText(req.body?.resumeText, MAX_RESUME_CHARS);
    const jobDescription = safeText(req.body?.jobDescription, MAX_JOB_DESCRIPTION_CHARS);
    const company = safeText(req.body?.company, 60, 'General practice');
    const role = safeText(req.body?.role, 100, 'Software Developer');
    const questionNumber = Number(req.body?.questionNumber);
    const history = normalizeHistory(req.body?.history);

    if (resumeText.length < 40 || jobDescription.length < 40) {
      return res.status(400).json({ message: 'The resume or job description is missing. Please restart the interview.' });
    }
    if (!Number.isInteger(questionNumber) || questionNumber < 2 || questionNumber > 10) {
      return res.status(400).json({ message: 'The interview question number is invalid.' });
    }
    if (history.length < questionNumber - 1) {
      return res.status(400).json({ message: 'Submit your previous answer before requesting the next question.' });
    }

    const result = await generateStructuredJson({
      schemaName: 'mock_interview_next_question',
      schema: nextQuestionSchema,
      systemPrompt: [
        'You are a professional, friendly interviewer conducting a fresher-level interview in India.',
        'Generate one concise next interview question tailored to the candidate resume, job description, role and previous answers.',
        'Ask a natural follow-up when the previous answer provides a useful detail to explore; otherwise move to a new relevant topic.',
        'Mix technical fundamentals, project discussion, problem solving, role knowledge and workplace scenarios.',
        'Do not repeat the opening introduction question. Keep the question suitable for a ten-minute interview.',
        'Do not include multiple questions in one response.'
      ].join(' '),
      userPrompt: `Question number: ${questionNumber} of 10. Company: ${company}. Role: ${role}.\nJOB DESCRIPTION:\n${jobDescription}\n\nRESUME TEXT:\n${resumeText}\n\nPREVIOUS QUESTION AND ANSWERS:\n${JSON.stringify(history)}\n\nWrite only the next question and the skill area it is checking.`
    });

    return res.status(200).json({
      question: safeText(result.question, 700, 'Can you describe one project where you used the skills required for this role?'),
      focus: safeText(result.focus, 100, 'Role fundamentals')
    });
  } catch (error) {
    return sendRouteError(res, error, 'Could not generate the next interview question. Please try again.');
  }
});

router.post('/mock-interview/evaluate', authenticateUser, async (req, res) => {
  try {
    const resumeText = safeText(req.body?.resumeText, MAX_RESUME_CHARS);
    const jobDescription = safeText(req.body?.jobDescription, MAX_JOB_DESCRIPTION_CHARS);
    const company = safeText(req.body?.company, 60, 'General practice');
    const role = safeText(req.body?.role, 100, 'Software Developer');
    const history = normalizeHistory(req.body?.history);

    if (!history.length) {
      return res.status(400).json({ message: 'There are no interview answers to evaluate.' });
    }

    const result = await generateStructuredJson({
      schemaName: 'mock_interview_feedback',
      schema: evaluationSchema,
      systemPrompt: [
        'You are a fair and supportive interviewer assessing a fresher-level candidate.',
        'Evaluate only the answers that were actually submitted. Do not invent skills or claim the candidate said something that is not in the transcript.',
        'Score clarity, relevance, technical correctness, structure and communication relative to the provided role and job description.',
        'Be constructive and specific. Do not penalise accent or minor grammar errors.',
        'If the interview ended before ten answers, assess the available answers and mention the limited sample in the feedback.',
        'Return an integer score from 0 to 100, practical strengths, actionable improvements, technical feedback, communication feedback and one recommendation.'
      ].join(' '),
      userPrompt: `Company: ${company}. Role: ${role}.\nJOB DESCRIPTION:\n${jobDescription}\n\nRESUME TEXT:\n${resumeText}\n\nINTERVIEW TRANSCRIPT:\n${JSON.stringify(history)}`
    });

    const overallScore = Math.max(0, Math.min(100, Number(result.overallScore) || 0));
    const recommendationOptions = ['Ready for more practice', 'Almost there', 'Keep practising'];
    return res.status(200).json({
      overallScore,
      strengths: Array.isArray(result.strengths) ? result.strengths.slice(0, 6).map(item => safeText(item, 240)).filter(Boolean) : [],
      improvements: Array.isArray(result.improvements) ? result.improvements.slice(0, 6).map(item => safeText(item, 240)).filter(Boolean) : [],
      technicalFeedback: safeText(result.technicalFeedback, 1200, 'Review the core technical topics listed in the job description.'),
      communicationFeedback: safeText(result.communicationFeedback, 1200, 'Practise giving concise answers with a clear beginning, middle and conclusion.'),
      recommendation: recommendationOptions.includes(result.recommendation) ? result.recommendation : 'Keep practising'
    });
  } catch (error) {
    return sendRouteError(res, error, 'Could not evaluate the mock interview. Please try again.');
  }
});

module.exports = router;
