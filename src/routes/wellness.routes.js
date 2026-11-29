const express = require('express');

const authenticateUser = require('../middleware/auth.middleware');

const router = express.Router();

const ALLOWED_DURATIONS = [15, 30, 45];
const ALLOWED_ACTIVITIES = ['meditation', 'workout'];
const GROQ_MODEL = 'openai/gpt-oss-20b';
const GROQ_CHAT_COMPLETIONS_URL = 'https://api.groq.com/openai/v1/chat/completions';

const WELLNESS_PLAN_SCHEMA = {
    type: 'object',
    properties: {
        title: { type: 'string' },
        introduction: { type: 'string' },
        safetyNote: { type: 'string' },
        steps: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    title: { type: 'string' },
                    description: { type: 'string' },
                    durationSeconds: { type: 'integer' },
                    kind: {
                        type: 'string',
                        enum: [
                            'breathing',
                            'mindfulness',
                            'reflection',
                            'warmup',
                            'exercise',
                            'rest',
                            'cooldown'
                        ]
                    }
                },
                required: ['title', 'description', 'durationSeconds', 'kind'],
                additionalProperties: false
            }
        }
    },
    required: ['title', 'introduction', 'safetyNote', 'steps'],
    additionalProperties: false
};

function safeText(value, maxLength, fallback = '') {
    if (typeof value !== 'string') {
        return fallback;
    }

    return value.trim().replace(/\s+/g, ' ').slice(0, maxLength) || fallback;
}

/**
 * Ask Groq for schema-constrained JSON instead of relying on prompt-only JSON.
 * GPT-OSS 20B supports Groq strict Structured Outputs.
 */
async function generateWellnessJson(messages) {
    const apiKey = process.env.GROQ_API_KEY;

    if (!apiKey) {
        throw new Error('GROQ_API_KEY is not configured.');
    }

    if (typeof fetch !== 'function') {
        throw new Error('Native fetch is unavailable. Run the backend on Node.js 18 or later.');
    }

    const response = await fetch(GROQ_CHAT_COMPLETIONS_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            model: GROQ_MODEL,
            messages,
            temperature: 0.3,
            max_completion_tokens: 4096,
            response_format: {
                type: 'json_schema',
                json_schema: {
                    name: 'wellness_session_plan',
                    strict: true,
                    schema: WELLNESS_PLAN_SCHEMA
                }
            }
        })
    });

    const responseText = await response.text();
    let payload;

    try {
        payload = responseText ? JSON.parse(responseText) : {};
    } catch (parseError) {
        throw new Error(`Groq returned a non-JSON API response (HTTP ${response.status}).`);
    }

    if (!response.ok) {
        const apiMessage = payload?.error?.message || `Groq request failed with HTTP ${response.status}.`;
        throw new Error(`Groq API error: ${apiMessage}`);
    }

    const choice = payload?.choices?.[0];
    const content = choice?.message?.content;

    if (choice?.finish_reason === 'length') {
        throw new Error('Groq response reached the output token limit.');
    }

    if (typeof content !== 'string' || !content.trim()) {
        throw new Error('Groq returned an empty wellness plan.');
    }

    // Strict Structured Outputs guarantees valid JSON matching the schema.
    // Keep JSON.parse as a defensive check in case the API response changes.
    let parsed;

    try {
        parsed = JSON.parse(content);
    } catch (error) {
        console.error('Groq returned invalid plan JSON despite strict schema mode.');
        throw new Error('Groq returned an invalid wellness plan. Please retry.');
    }

    return {
        parsed,
        model: payload.model || GROQ_MODEL
    };
}

function normalizeSteps(rawSteps, activity, targetSeconds) {
    if (!Array.isArray(rawSteps)) {
        throw new Error('AI session plan is missing its steps.');
    }

    const minimumStepCount = activity === 'workout' ? 6 : 4;
    const steps = rawSteps
        .slice(0, 12)
        .map((step, index) => {
            const defaultKind = activity === 'meditation' ? 'mindfulness' : 'exercise';
            const allowedKinds = new Set([
                'breathing',
                'mindfulness',
                'reflection',
                'warmup',
                'exercise',
                'rest',
                'cooldown'
            ]);
            const kind = allowedKinds.has(step?.kind) ? step.kind : defaultKind;
            const suppliedDuration = Number(step?.durationSeconds);
            const rawDuration = Number.isFinite(suppliedDuration) && suppliedDuration > 0
                ? Math.max(30, Math.min(1200, suppliedDuration))
                : 60;

            return {
                title: safeText(step?.title, 70, `Step ${index + 1}`),
                description: safeText(
                    step?.description,
                    360,
                    'Move slowly, stay comfortable and follow your own pace.'
                ),
                kind,
                rawDuration
            };
        })
        .filter(step => step.title && step.description);

    if (steps.length < minimumStepCount) {
        throw new Error(
            `AI generated too few session steps. Expected at least ${minimumStepCount}. Please try again.`
        );
    }

    // Ensure every step gets at least 30 seconds while preserving the
    // exact total session duration selected by the user.
    const minimumPerStep = 30;
    if (steps.length * minimumPerStep > targetSeconds) {
        throw new Error('The generated session contains too many steps for the selected duration.');
    }

    const rawTotal = steps.reduce((sum, step) => sum + step.rawDuration, 0);
    const distributableSeconds = targetSeconds - (minimumPerStep * steps.length);
    let assigned = 0;

    return steps.map((step, index) => {
        const durationSeconds = index === steps.length - 1
            ? targetSeconds - assigned
            : minimumPerStep + Math.floor(
                (step.rawDuration / rawTotal) * distributableSeconds
            );

        assigned += durationSeconds;

        return {
            title: step.title,
            description: step.description,
            kind: step.kind,
            durationSeconds
        };
    });
}

router.post('/plan', authenticateUser, async (req, res) => {
    try {
        const {
            activity,
            durationMinutes,
            focus,
            fitnessLevel
        } = req.body || {};

        if (!ALLOWED_ACTIVITIES.includes(activity)) {
            return res.status(400).json({
                message: 'Choose meditation or workout.'
            });
        }

        const duration = Number(durationMinutes);

        if (!ALLOWED_DURATIONS.includes(duration)) {
            return res.status(400).json({
                message: 'Session duration must be 15, 30 or 45 minutes.'
            });
        }

        const meditationFocuses = [
            'stress reset',
            'focus and clarity',
            'sleep wind-down'
        ];
        const workoutFocuses = [
            'low-impact full body',
            'mobility and flexibility',
            'bodyweight strength'
        ];
        const requestedFocus = safeText(focus, 70);
        const allowedFocuses = activity === 'meditation'
            ? meditationFocuses
            : workoutFocuses;
        const safeFocus = allowedFocuses.includes(requestedFocus)
            ? requestedFocus
            : allowedFocuses[0];

        const safeLevel = fitnessLevel === 'intermediate'
            ? 'intermediate'
            : 'beginner';

        const targetSeconds = duration * 60;

        const systemPrompt = `
You are a careful, supportive wellness session planner inside a general wellbeing app.
Create practical, beginner-friendly guided sessions. Do not diagnose, treat, or promise medical outcomes.
Return data that matches the supplied JSON schema exactly.

Rules:
- The requested duration is exactly ${duration} minutes (${targetSeconds} seconds).
- Include 4 to 10 steps for meditation and 6 to 12 steps for workout.
- Durations are estimates; the application will scale them to fit the exact selected session length.
- Keep each step title short and each description concise enough to read on a phone.
- Do not include external links, equipment purchases, calorie estimates, or medical claims.
- For meditation: use a gentle, calm tone; invite rather than command; keep breathing natural; never instruct forceful breathing or prolonged breath holds; remind the user they may keep their eyes open.
- For workout: use safe, low-impact bodyweight movements; include warm-up and cooldown; include rest/recovery; offer a simpler modification where useful; avoid dangerous or high-impact movements, especially for beginners.
- Do not pretend that this routine is medical or physiotherapy advice.
`;

        const userPrompt = activity === 'meditation'
            ? `
Create a ${duration}-minute guided meditation session.
Focus: ${safeFocus}.
Make the steps flow from arrival and settling, through the main practice, to a gentle closing.
`
            : `
Create a ${duration}-minute general bodyweight workout.
Focus: ${safeFocus}.
Experience level: ${safeLevel}.
No equipment.
Build a balanced routine with warm-up, suitable exercise blocks, recovery/rest and cooldown.
Keep movements simple and time-based.
`;

        const { parsed, model } = await generateWellnessJson([
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
        ]);

        const steps = normalizeSteps(
            parsed.steps,
            activity,
            targetSeconds
        );

        const plan = {
            title: safeText(
                parsed.title,
                90,
                activity === 'meditation' ? 'Your mindful reset' : 'Your movement session'
            ),
            introduction: safeText(
                parsed.introduction,
                220,
                'A guided session created around your selected time and focus.'
            ),
            safetyNote: safeText(
                parsed.safetyNote,
                240,
                activity === 'meditation'
                    ? 'Stay comfortable, breathe naturally and stop if anything feels uncomfortable.'
                    : 'Move within a comfortable range and stop if you feel pain, dizziness or unusual discomfort.'
            ),
            steps
        };

        return res.status(200).json({
            plan,
            totalDurationSeconds: steps.reduce(
                (sum, step) => sum + step.durationSeconds,
                0
            ),
            model
        });
    } catch (error) {
        console.error('Wellness plan generation error:', error);

        const isConfigurationError =
            /GROQ_API_KEY|API key|api key/i.test(error.message || '');

        return res.status(isConfigurationError ? 503 : 502).json({
            message: isConfigurationError
                ? 'AI wellness service is not configured. Check GROQ_API_KEY on the backend.'
                : 'Could not generate the wellness session. Please try again.'
        });
    }
});

module.exports = router;
