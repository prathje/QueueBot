// Test setup file
// Add any global test configuration here

// A developer's .env must not change what the tests see: dotenv leaves a variable alone that is set already, also to
// nothing. Tests that want simulated players switch them on themselves.
process.env.TOURNAMENT_TEST_PLAYERS = '';
