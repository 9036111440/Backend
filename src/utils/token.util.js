const jwt = require('jsonwebtoken');

const generateAccessToken = (user) => {

    return jwt.sign(
        {
            userId: user._id.toString(),
            email: user.email
        },
        process.env.JWT_ACCESS_SECRET,
        {
            expiresIn: process.env.ACCESS_TOKEN_EXPIRES_IN || '15m'
        }
    );
};

const REFRESH_TOKEN_SECRET = process.env.JWT_REFRESH_SECRET;

function generateRefreshToken(user) {
    if (!REFRESH_TOKEN_SECRET) {
        throw new Error('JWT_REFRESH_SECRET is not configured');
    }

    return jwt.sign(
        {
            userId: user._id.toString(),
            tokenType: 'refresh'
        },
        REFRESH_TOKEN_SECRET,
        {
            expiresIn: '7d'
        }
    );
}

function verifyRefreshToken(token) {
    const decoded = jwt.verify(
        token,
        REFRESH_TOKEN_SECRET
    );

    if (decoded.tokenType !== 'refresh') {
        throw new Error('Invalid refresh token type');
    }

    return decoded;
}



module.exports = {
    generateAccessToken,
    generateRefreshToken,
    verifyRefreshToken
};