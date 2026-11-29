const express = require('express');
const authenticateUser = require('../middleware/auth.middleware');

const router = express.Router();

const ALLOWED_STYLES = {
    anime: 'Anime illustration with expressive character design, polished cel shading, intentional line art, rich colour and cinematic lighting.',
    'digital-art': 'High-detail digital concept art with confident composition, layered detail, refined lighting and a professional illustration finish.',
    watercolor: 'Traditional watercolor painting, translucent pigment washes, soft edges, subtle paper texture and an elegant colour palette.',
    photorealistic: 'Photorealistic image with natural materials, believable lighting, accurate perspective and realistic fine details.',
    '3d-render': 'High-quality 3D render with dimensional forms, refined materials, soft global illumination and polished composition.',
    storybook: 'Whimsical storybook illustration with warm gentle colours, charming details and a hand-painted fairytale atmosphere.',
    'pixel-art': 'Carefully composed retro pixel art with a coherent limited palette, crisp pixel clusters and deliberate pixel-level detail.'
};

const COMPOSITIONS = {
    square: 'Use a balanced square composition with the main subject comfortably centred.',
    landscape: 'Compose the scene as a wide cinematic landscape, with a clear horizontal flow and enough environmental detail around the focal subject.',
    portrait: 'Compose the subject vertically, with a clear full-height or upper-body focal point and visually balanced space above and below.'
};

// FLUX.1 schnell accepts 4 to 8 diffusion steps. More steps take longer
// and use more Workers AI Neurons, so expose three simple choices in the UI.
const QUALITY_STEPS = {
    low: 4,
    medium: 6,
    high: 8
};

const MAX_PROMPT_LENGTH = 1500;
const USER_LIMIT = 8;
const WINDOW_MS = 60 * 60 * 1000;
const generationWindows = new Map();

function cleanPrompt(value) {
    if (typeof value !== 'string') return '';
    return value.trim().replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function consumeUserQuota(userId) {
    const now = Date.now();
    const current = generationWindows.get(userId) || { startedAt: now, count: 0 };

    if (now - current.startedAt >= WINDOW_MS) {
        current.startedAt = now;
        current.count = 0;
    }

    if (current.count >= USER_LIMIT) {
        generationWindows.set(userId, current);
        return {
            allowed: false,
            retryAfterSeconds: Math.max(1, Math.ceil((WINDOW_MS - (now - current.startedAt)) / 1000))
        };
    }

    current.count += 1;
    generationWindows.set(userId, current);
    return { allowed: true };
}

function buildPrompt(prompt, style, composition) {
    return [
        prompt,
        `Art direction: ${ALLOWED_STYLES[style]}`,
        `Composition: ${COMPOSITIONS[composition]}`,
        'Create one original, visually coherent image with a strong focal point and intentional lighting. Do not add captions, watermarks, logos or decorative text unless the user explicitly asks for text in the artwork.'
    ].join('\n\n');
}

async function runCloudflareImageModel(prompt, steps) {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;
    const model = process.env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell';

    if (!accountId || !apiToken) {
        const error = new Error('Cloudflare Workers AI is not configured. Add CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN to the backend .env file.');
        error.status = 503;
        throw error;
    }

    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);

    try {
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiToken}`,
                'Content-Type': 'application/json'
            },
body: JSON.stringify({
    prompt,
    steps
}),
            signal: controller.signal
        });

        const contentType = response.headers.get('content-type') || '';
        let imageBase64 = '';
        let mimeType = 'image/jpeg';
        let providerError = '';

        if (contentType.startsWith('image/')) {
            const imageBuffer = Buffer.from(await response.arrayBuffer());
            imageBase64 = imageBuffer.toString('base64');
            mimeType = contentType.split(';')[0] || 'image/jpeg';
        } else {
            const rawBody = await response.text();
            let payload;
            try {
                payload = rawBody ? JSON.parse(rawBody) : {};
            } catch (_) {
                payload = {};
            }

            imageBase64 = payload && payload.result && payload.result.image
                ? payload.result.image
                : (payload && payload.image) || '';
            providerError = payload && Array.isArray(payload.errors) && payload.errors.length
                ? String(payload.errors[0].message || payload.errors[0].code || 'Cloudflare image request failed.')
                : '';
        }

        if (!response.ok) {
            const error = new Error(providerError || `Cloudflare Workers AI returned HTTP ${response.status}.`);
            error.status = response.status;
            throw error;
        }

        if (!imageBase64) {
            const error = new Error(providerError || 'The image model did not return image data.');
            error.status = 502;
            throw error;
        }

        return { imageBase64, mimeType, model };
    } finally {
        clearTimeout(timeout);
    }
}

router.post('/generate', authenticateUser, async (req, res) => {
    try {
        const userId = req.user && req.user.userId;
        if (!userId) {
            return res.status(401).json({ message: 'Authentication required.' });
        }

        const prompt = cleanPrompt(req.body && req.body.prompt);
        const style = req.body && req.body.style;
        const composition = req.body && req.body.aspectRatio;
        const quality = req.body && req.body.quality;

        if (!prompt) {
            return res.status(400).json({ message: 'Please enter an image prompt.' });
        }
        if (prompt.length > MAX_PROMPT_LENGTH) {
            return res.status(400).json({ message: `Prompt must be ${MAX_PROMPT_LENGTH} characters or fewer.` });
        }
        if (!Object.prototype.hasOwnProperty.call(ALLOWED_STYLES, style)) {
            return res.status(400).json({ message: 'Choose a supported art style.' });
        }
        if (!Object.prototype.hasOwnProperty.call(COMPOSITIONS, composition)) {
            return res.status(400).json({ message: 'Choose square, wide or portrait composition.' });
        }
        if (!Object.prototype.hasOwnProperty.call(QUALITY_STEPS, quality)) {
            return res.status(400).json({ message: 'Choose draft, balanced or detailed rendering.' });
        }

        const quota = consumeUserQuota(String(userId));
        if (!quota.allowed) {
            res.setHeader('Retry-After', String(quota.retryAfterSeconds));
            return res.status(429).json({
                message: 'You have reached the app limit of 8 images per hour. Please try again later.'
            });
        }

        const model = process.env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell';
        const result = await runCloudflareImageModel(
            buildPrompt(prompt, style, composition),
            QUALITY_STEPS[quality]
        );

        return res.status(200).json({
            imageBase64: result.imageBase64,
            mimeType: result.mimeType,
            prompt,
            model,
            size: 'model-default-output',
            quality,
            steps: QUALITY_STEPS[quality]
        });
    } catch (error) {
        console.error('Cloudflare image generation error:', error);

        const status = Number(error && error.status);
        const message = String(error && error.message || '').toLowerCase();

        if (error && error.name === 'AbortError') {
            return res.status(504).json({ message: 'Image generation took too long. Please try again.' });
        }
        if (status === 401 || status === 403) {
            return res.status(503).json({
                message: 'Cloudflare rejected the API token. Check the Account ID and make sure the token has Workers AI permissions.'
            });
        }
        if (status === 429 || message.includes('quota') || message.includes('neuron')) {
            return res.status(429).json({
                message: 'Cloudflare Workers AI is rate-limited or its free daily Neuron allowance has been used. Please try after the quota resets.'
            });
        }
        if (status === 400) {
            return res.status(400).json({ message: 'The prompt could not be processed. Try simplifying or changing it.' });
        }
        if (status === 503 || status === 504) {
            return res.status(status).json({ message: error.message || 'Cloudflare image generation is temporarily unavailable.' });
        }

        return res.status(502).json({ message: 'Could not generate the image right now. Please try again.' });
    }
});

module.exports = router;
