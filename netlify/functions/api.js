const { PassThrough } = require('stream');
const { parse } = require('url');
const app = require('../../server');

// Prevent unhandled errors from crashing the Lambda process
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

exports.handler = async (event, context) => {
  let resolved = false;

  try {
    const { rawPath, httpMethod: method, headers, queryStringParameters, body, isBase64Encoded } = event;

    const url = parse(`http://localhost${rawPath}`, true);
    url.query = { ...url.query, ...queryStringParameters };

    const req = new PassThrough();
    req.method = method;
    req.url = url.pathname;
    req.headers = { ...headers, host: 'localhost' };
    req.query = url.query;

    if (body) {
      const data = isBase64Encoded ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8');
      req.end(data);
    } else {
      req.end();
    }

    const chunks = [];
    const res = new PassThrough();
    res.statusCode = 200;
    res._headers = {};
    res.setHeader = (name, value) => { res._headers[name] = value; };
    res.getHeader = (name) => res._headers[name];
    res.removeHeader = (name) => { delete res._headers[name]; };
    res.writeHead = (code, hdrs) => {
      res.statusCode = code;
      if (hdrs) Object.assign(res._headers, hdrs);
    };
    res.write = (chunk) => { chunks.push(Buffer.from(chunk)); return true; };
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      res.emit('end');
    };

    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      if (resolved) return;
      resolved = true;
      const bodyBuffer = Buffer.concat(chunks);
      const text = bodyBuffer.toString('utf8');
      const headers = { 'content-type': 'application/json', ...res._headers };
      resolve({
        statusCode: res.statusCode,
        headers,
        body: text,
        isBase64Encoded: false,
      });
    });

    app(req, res, (err) => {
      if (resolved) return;
      resolved = true;
      resolve({
        statusCode: err ? (err.status || 500) : 500,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: err ? (err.message || 'Something went wrong.') : 'Something went wrong.' }),
      });
    });
  } catch (err) {
    if (!resolved) {
      resolved = true;
      resolve({
        statusCode: 500,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: err.message || 'Something went wrong.' }),
      });
    }
  }
};
