const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const Conversation = require('../models/conversation.model');
const authenticateUser = require('../middleware/auth.middleware');
const User = require('../models/user.model');
const AiUsage = require('../models/ai-usage.model');
const MessageFeedback = require('../models/message-feedback.model');

const {
    generateTextResponse,
    generateImageResponse,
    generatePdfResponse
} = require('../services/groq.service');

const { generateConversationPdf } = require('../services/conversation-pdf.service');
const { sendConversationPdfEmail } = require('../services/email.service');
const { extractPdfText } = require('../services/pdf.service');

// NEW: markdown cleaner
const { cleanAiText } = require('../utils/clean-text');

const router = express.Router();

const upload = multer({
    dest: 'uploads/',
    limits: { fileSize: 20 * 1024 * 1024 }
});

// Helper: build PDF system message
function buildPdfSystemMessage(pdfContext) {
    return {
        role: 'system',
        content:
            `The user previously uploaded a PDF document. Use the following content to answer questions when relevant. If the question is unrelated to the PDF, answer normally.\n\nPDF CONTENT:\n\n${pdfContext}`
    };
}

// Helper: safe file name from title
function makeSafeTitle(title) {
    return (title || 'conversation')
        .replace(/[^a-z0-9]/gi, '-')
        .replace(/-+/g, '-')
        .toLowerCase();
}


// =====================================================
// SEND MESSAGE
// =====================================================

router.post(
    '/message',
    authenticateUser,
    upload.single('file'),

    async (req, res) => {
        try {
            let pdfText = '';
            const file = req.file;

            if (file && file.mimetype === 'application/pdf') {
                const result = await extractPdfText(file.path);
                pdfText = result.text;
                // fs.unlinkSync(file.path);

                console.log(`PDF extracted: ${result.pages} pages`);
                console.log(`Extracted characters: ${pdfText.length}`);
            }

            const userId = req.user.userId;
            const user = await User.findById(userId);

            if (!user) {
                return res.status(404).json({ message: 'User not found' });
            }

            const message = req.body.message?.trim();

            if (!message && !file) {
                return res.status(400).json({
                    message: 'Message or attachment is required'
                });
            }

            // -------------------------
            // Find/create conversation
            // -------------------------

            let conversation;

            if (req.body.conversationId) {
                conversation = await Conversation.findOne({
                    _id: req.body.conversationId,
                    userId
                });
            }

            if (!conversation) {
                conversation = new Conversation({
                    userId,
                    title: message ? message.substring(0, 50) : 'New Chat',
                    messages: []
                });
            }

            // =================================
            // CHECK CHAT LIMIT
            // =================================

            if (user.plan === 'demo') {
                const userChatCount = conversation.messages.filter(
                    msg => msg.role === 'user'
                ).length;

                console.log(`📊 Demo chat usage: ${userChatCount}/100`);

                if (userChatCount >= 100) {
                    return res.status(403).json({
                        code: 'CHAT_LIMIT_REACHED',
                        message:
                            'You have reached the 100 message Demo limit for this conversation.',
                        plan: 'demo',
                        limit: 100,
                        used: userChatCount
                    });
                }
            }

            // -------------------------
            // Add user message
            // -------------------------

            const userMessage = {
                role: 'user',
                content: message || 'Attachment'
            };

            if (file) {
                userMessage.attachment = {
                    type: file.mimetype.startsWith('image/') ? 'image' : 'file',
                    fileName: file.originalname,
                    mimeType: file.mimetype,
                    fileUrl: `/uploads/${file.filename}`
                };
            }

            // Store extracted PDF text on the message so follow-up
            // questions can reuse it
            if (file && file.mimetype === 'application/pdf' && pdfText) {
                userMessage.pdfContext = pdfText;
            }

            conversation.messages.push(userMessage);

            // -------------------------
            // Generate AI response
            // -------------------------

            let aiResponse;
            let aiUsage;
            let aiModel;

            if (file && file.mimetype === 'application/pdf') {
                const pdfResult = await generatePdfResponse(pdfText, message);

                aiResponse = pdfResult.content;
                aiUsage = pdfResult.usage;
                aiModel = pdfResult.model;
            }
            else if (file && file.mimetype.startsWith('image/')) {
                const imageBuffer = fs.readFileSync(file.path);
                const imageBase64 = imageBuffer.toString('base64');

                const imageResult = await generateImageResponse(
                    message,
                    imageBase64,
                    file.mimetype
                );

                aiResponse = imageResult.content;
                aiUsage = imageResult.usage;
                aiModel = imageResult.model;
            }
            else {
                // Most recent PDF context in this conversation
                const pdfMessage = [...conversation.messages]
                    .reverse()
                    .find(msg => msg.pdfContext);

                const groqMessages = [];

                if (pdfMessage) {
                    groqMessages.push(buildPdfSystemMessage(pdfMessage.pdfContext));
                }

                groqMessages.push(
                    ...conversation.messages.map(msg => ({
                        role: msg.role,
                        content: msg.content
                    }))
                );

                const textResult = await generateTextResponse(groqMessages);

                aiResponse = textResult.content;
                aiUsage = textResult.usage;
                aiModel = textResult.model;
            }

            // -------------------------
            // CLEAN markdown (text, image and PDF branches)
            // -------------------------

            aiResponse = cleanAiText(aiResponse);

            // -------------------------
            // Save AI response
            // -------------------------

            conversation.messages.push({
                role: 'assistant',
                content: aiResponse
            });

            // -------------------------
            // Save AI usage
            // -------------------------

            if (aiUsage) {
                await AiUsage.create({
                    userId,
                    conversationId: conversation._id,
                    model: aiModel,
                    promptTokens: aiUsage.prompt_tokens || 0,
                    completionTokens: aiUsage.completion_tokens || 0,
                    totalTokens: aiUsage.total_tokens || 0
                });
            }

            await conversation.save();

            const savedAssistantMessage =
                conversation.messages[conversation.messages.length - 1];

            return res.status(200).json({
                conversationId: conversation._id,
                userMessage,
                assistantMessage: {
                    _id: savedAssistantMessage._id,
                    role: savedAssistantMessage.role,
                    content: savedAssistantMessage.content
                }
            });

        } catch (error) {
            console.error('Chat error:', error);

            return res.status(500).json({
                message: 'Failed to process chat'
            });
        }
    }
);


// =====================================================
// GET USER + GROUP CONVERSATIONS
// =====================================================

router.get(
    '/conversations',
    authenticateUser,

    async (req, res) => {
        try {
            const userId = req.user.userId;

            console.log('📋 Loading conversations for user:', userId);

            // Personal: userId = current user
            // Group: owner OR participants.userId = current user
            const conversations = await Conversation
                .find({
                    $or: [
                        { userId },
                        { 'participants.userId': userId }
                    ]
                })
                .sort({ updatedAt: -1 })
                .select(
                    '_id title createdAt updatedAt messages isGroup participants userId'
                );

            const result = conversations.map(conversation => ({
                id: conversation._id,
                title: conversation.title,
                updatedAt: conversation.updatedAt,
                messageCount: conversation.messages.length,
                isGroup: conversation.isGroup,
                ownerId: conversation.userId,
                memberCount: conversation.isGroup
                    ? conversation.participants.length
                    : 0
            }));

            console.log(`📋 Found ${result.length} conversations`);

            return res.status(200).json(result);

        } catch (error) {
            console.error('❌ Load conversations error:', error);

            return res.status(500).json({
                message: 'Failed to load conversations'
            });
        }
    }
);


// =====================================================
// GET ONE CONVERSATION
// =====================================================

router.get(
    '/conversations/:id',
    authenticateUser,

    async (req, res) => {
        try {
            const conversation = await Conversation.findOne({
                _id: req.params.id,
                userId: req.user.userId
            });

            if (!conversation) {
                return res.status(404).json({
                    message: 'Conversation not found'
                });
            }

            res.json(conversation);

        } catch (error) {
            console.error(error);

            res.status(500).json({
                message: 'Failed to load conversation'
            });
        }
    }
);


// ============================================================
// REGENERATE LAST AI RESPONSE
// ============================================================

router.post(
    '/regenerate',
    authenticateUser,

    async (req, res) => {
        try {
            const { conversationId } = req.body;

            if (!conversationId) {
                return res.status(400).json({
                    message: 'conversationId is required'
                });
            }

            const userId = req.user?.userId;

            if (!userId) {
                return res.status(401).json({
                    message: 'Authentication required'
                });
            }

            const conversation = await Conversation.findOne({
                _id: conversationId,
                userId
            });

            if (!conversation) {
                return res.status(404).json({
                    message: 'Conversation not found'
                });
            }

            // ---------------------------------------------
            // FIND LAST ASSISTANT MESSAGE
            // ---------------------------------------------

            let lastAssistantIndex = -1;

            for (let i = conversation.messages.length - 1; i >= 0; i--) {
                if (conversation.messages[i].role === 'assistant') {
                    lastAssistantIndex = i;
                    break;
                }
            }

            if (lastAssistantIndex === -1) {
                return res.status(400).json({
                    message: 'No AI response available to regenerate'
                });
            }

            // ---------------------------------------------
            // FIND USER MESSAGE BEFORE AI RESPONSE
            // ---------------------------------------------

            let userMessageIndex = -1;

            for (let i = lastAssistantIndex - 1; i >= 0; i--) {
                if (conversation.messages[i].role === 'user') {
                    userMessageIndex = i;
                    break;
                }
            }

            if (userMessageIndex === -1) {
                return res.status(400).json({
                    message: 'Unable to find the original user message'
                });
            }

            // ---------------------------------------------
            // PREPARE GROQ MESSAGES
            // ---------------------------------------------

            const pdfMessage = [...conversation.messages]
                .slice(0, userMessageIndex + 1)
                .reverse()
                .find(msg => msg.pdfContext);

            const groqMessages = [];

            if (pdfMessage) {
                groqMessages.push(buildPdfSystemMessage(pdfMessage.pdfContext));
            }

            // Only messages BEFORE the old assistant response
            const messagesBeforeAssistant = conversation.messages
                .slice(0, lastAssistantIndex)
                .map(msg => ({
                    role: msg.role,
                    content: msg.content
                }));

            groqMessages.push(...messagesBeforeAssistant);

            // ---------------------------------------------
            // GENERATE NEW RESPONSE (bug fix: use .content)
            // ---------------------------------------------

            const result = await generateTextResponse(groqMessages);
            const aiResponse = cleanAiText(result.content);

            // ---------------------------------------------
            // REPLACE OLD AI RESPONSE
            // ---------------------------------------------

            const assistantMessage = conversation.messages[lastAssistantIndex];
            assistantMessage.content = aiResponse;

            // Old feedback no longer applies
            await MessageFeedback.deleteMany({
                conversationId,
                messageId: assistantMessage._id
            });

            // Track usage for the regenerated response
            if (result.usage) {
                await AiUsage.create({
                    userId,
                    conversationId: conversation._id,
                    model: result.model,
                    promptTokens: result.usage.prompt_tokens || 0,
                    completionTokens: result.usage.completion_tokens || 0,
                    totalTokens: result.usage.total_tokens || 0
                });
            }

            await conversation.save();

            return res.status(200).json({
                conversationId: conversation._id,
                messageId: assistantMessage._id,
                role: 'assistant',
                content: aiResponse
            });

        } catch (error) {
            console.error('Regenerate error:', error);

            return res.status(500).json({
                message: 'Failed to regenerate AI response'
            });
        }
    }
);


// ============================================================
// AI MESSAGE FEEDBACK
// ============================================================

router.post(
    '/feedback',
    authenticateUser,

    async (req, res) => {
        try {
            const { conversationId, messageId, feedback } = req.body;

            if (!conversationId || !messageId || !feedback) {
                return res.status(400).json({
                    message: 'conversationId, messageId and feedback are required'
                });
            }

            if (!['up', 'down'].includes(feedback)) {
                return res.status(400).json({
                    message: 'Feedback must be up or down'
                });
            }

            const userId = req.user?.userId;

            if (!userId) {
                return res.status(401).json({
                    message: 'Authentication required'
                });
            }

            const conversation = await Conversation.findOne({
                _id: conversationId,
                userId
            });

            if (!conversation) {
                return res.status(404).json({
                    message: 'Conversation not found'
                });
            }

            const message = conversation.messages.id(messageId);

            if (!message) {
                return res.status(404).json({
                    message: 'Message not found'
                });
            }

            if (message.role !== 'assistant') {
                return res.status(400).json({
                    message: 'Feedback can only be given to AI messages'
                });
            }

            const savedFeedback = await MessageFeedback.findOneAndUpdate(
                { userId, messageId },
                { $set: { conversationId, feedback } },
                { new: true, upsert: true, setDefaultsOnInsert: true }
            );

            return res.status(200).json({
                message: 'Feedback saved successfully',
                feedback: savedFeedback.feedback
            });

        } catch (error) {
            console.error('Feedback error:', error);

            return res.status(500).json({
                message: 'Failed to save feedback'
            });
        }
    }
);


// =====================================================
// EXPORT CONVERSATION AS PDF
// =====================================================

router.get(
    '/conversations/:id/pdf',
    authenticateUser,

    async (req, res) => {
        try {
            const conversation = await Conversation.findOne({
                _id: req.params.id,
                userId: req.user?.userId
            });

            if (!conversation) {
                return res.status(404).json({
                    message: 'Conversation not found'
                });
            }

            const pdfBuffer = await generateConversationPdf(conversation);
            const safeTitle = makeSafeTitle(conversation.title);

            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader(
                'Content-Disposition',
                `attachment; filename="${safeTitle}.pdf"`
            );
            res.setHeader('Content-Length', pdfBuffer.length);

            return res.send(pdfBuffer);

        } catch (error) {
            console.error('Conversation PDF export error:', error);

            return res.status(500).json({
                message: 'Failed to generate conversation PDF'
            });
        }
    }
);


// =====================================================
// EMAIL CONVERSATION AS PDF
// =====================================================

router.post(
    '/conversations/:id/email-pdf',
    authenticateUser,

    async (req, res) => {
        try {
            const userId = req.user?.userId;

            if (!userId) {
                return res.status(401).json({
                    message: 'Authentication required'
                });
            }

            const conversation = await Conversation.findOne({
                _id: req.params.id,
                userId
            });

            if (!conversation) {
                return res.status(404).json({
                    message: 'Conversation not found'
                });
            }

            const user = await User
                .findById(userId)
                .select('email firstName lastName');

            if (!user) {
                return res.status(404).json({ message: 'User not found' });
            }

            if (!user.email) {
                return res.status(400).json({
                    message: 'User email is not available'
                });
            }

            const pdfBuffer = await generateConversationPdf(conversation);
            const fileName = `${makeSafeTitle(conversation.title)}.pdf`;

            await sendConversationPdfEmail(
                user.email,
                pdfBuffer,
                fileName,
                conversation.title
            );

            return res.status(200).json({
                message: 'Conversation PDF sent to your email',
                email: user.email
            });

        } catch (error) {
            console.error('Conversation email PDF error:', error);

            return res.status(500).json({
                message: 'Failed to email conversation PDF'
            });
        }
    }
);

module.exports = router;
