if (
  process.env.DEMO_MODE === 'false'
  && process.env.DATABASE_URL
  && process.env.NODE_ENV !== 'test'
  && !process.env.SLIPSMART_DB_PATH
) {
  module.exports = require('./db/postgres');
} else {
  module.exports = require('./db/sqlite');
}
