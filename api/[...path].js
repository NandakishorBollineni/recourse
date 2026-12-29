const { handle } = require('../src/app');

// Catch-all: /api/* reaches this function with the original URL intact.
module.exports = async (req, res) => handle(req, res);
