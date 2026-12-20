const { parse } = require('url');
const app = require('../../server');

exports.handler = async (event, context) => {
  return new Promise((resolve, reject) => {
    const { rawPath, httpMethod: method, headers, queryStringParameters, body, isBase64Encoded } = event;

    const url = parse(`http://localhost${rawPath}`, true);
    url.query = { ...url.query, ...queryStringParameters };

    const chunks = [];
    const req = {
      method,
      url: url.pathname,
      headers: { ...headers, host: 'localhost' },
      query: url.query,
      on(ev, cb) {
        if (ev === 'data') {
          if (body) {
            const data = isBase64Encoded ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8');
            cb(data);
          }
        } else if (ev === 'end') {
          cb();
        }
      },
    };

    let resolveDone = false;
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(name, value) {
        res.headers[name] = value;
      },
      writeHead(code, headers) {
        res.statusCode = code;
        if (headers) Object.assign(res.headers, headers);
      },
      write(chunk) {
        chunks.push(Buffer.from(chunk));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.from(chunk));
        if (resolveDone) return;
        resolveDone = true;
        const bodyBuffer = Buffer.concat(chunks);
        const text = bodyBuffer.toString('utf8');
        const isJson = /^[\x00-\x7F]*$/.test(text) && text.length > 0;
        resolve({
          statusCode: res.statusCode,
          headers: { 'content-type': 'application/json', ...res.headers },
          body: isJson ? text : bodyBuffer.toString('base64'),
          isBase64Encoded: !isJson && bodyBuffer.length > 0,
        });
      },
    };

    app(req, res, (err) => {
      if (err) {
        resolve({
          statusCode: err.status || 500,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: err.message || 'Something went wrong.' }),
        });
      }
    });
  });
};
