const aiProvider = require('./aiProvider');
const gemini = require('./gemini');

function generateOddsFromScreenshot(imagePath, mimeType, { tenantId, userId } = {}) {
  return aiProvider.generateOdds({
    prompt: gemini.PROMPT,
    image: { path: imagePath, mimeType },
    tenantId,
    userId,
  });
}

function predictFixture(fixture, { tenantId, userId } = {}) {
  return aiProvider.generateOdds({
    prompt: `${gemini.FIXTURE_PROMPT}\n\nFixture to analyse:\n${gemini.buildFixtureText(fixture)}`,
    tenantId,
    userId,
  });
}

module.exports = {
  isConfigured: aiProvider.isConfigured,
  generateOdds: aiProvider.generateOdds,
  generateOddsFromScreenshot,
  predictFixture,
};
