const prefix = '/__v1auth';
const authorization = `Basic ${Buffer.from('用户: fixture-密码🔐 ', 'utf8').toString('base64')}`;
const requests = [];
const streams = new Map();
const sessions = new Map();
const pending = new Map();
const questions = new Map();
let serial = 0;
let messageSerial = 0;

function writeEvent(res, type, properties) {
  const data = `data: ${JSON.stringify({ type, properties })}\r\n\r\n`;
  const cut = Math.floor(data.length / 2);
  const chunks = [data.slice(0, cut), data.slice(cut, -3), data.slice(-3, -1), data.slice(-1)];
  const previous = streams.get(res) ?? Promise.resolve();
  streams.set(
    res,
    previous.then(async () => {
      for (const chunk of chunks) {
        if (res.destroyed) return;
        res.write(chunk);
        await new Promise(resolve => setTimeout(resolve, 1));
      }
    }),
  );
}

function emit(type, properties) {
  for (const res of streams.keys()) writeEvent(res, type, properties);
}

function complete(sid) {
  const messageId = `msg_${sid}_${++messageSerial}`;
  emit('message.updated', { sessionID: sid, info: { id: messageId, role: 'assistant' } });
  emit('message.part.updated', {
    sessionID: sid,
    part: { id: `part_${messageId}`, messageID: messageId, type: 'text', text: 'V1-AUTH-DONE' },
  });
  setTimeout(() => emit('session.idle', { sessionID: sid }), 400);
}

export async function handleV1Auth(req, res, url, send, readBody) {
  if (!url.pathname.startsWith(`${prefix}/`)) return false;
  const route = url.pathname.slice(prefix.length);
  if (route === '/__state') {
    send(res, 200, { requests, sessions: [...sessions.values()] });
    return true;
  }
  if (route === '/__reset') {
    requests.length = 0;
    sessions.clear();
    pending.clear();
    questions.clear();
    serial = 0;
    messageSerial = 0;
    send(res, 200, {});
    return true;
  }
  const authenticated =
    req.headers.authorization ===
    (route.startsWith('/v2/')
      ? `Basic ${Buffer.from('opencode:v2-fixture-password').toString('base64')}`
      : authorization);
  requests.push({ path: route, method: req.method, authenticated, directory: url.searchParams.get('directory') });
  if (!authenticated) {
    send(res, 401, { error: 'Unauthorized' });
    return true;
  }
  if (route === '/v2/api/info') send(res, 200, { version: 'auth-fixture', pid: 1, urls: [], paths: { tmp: '/tmp' } });
  else if (route === '/v2/api/agent') send(res, 200, { data: [{ name: 'build' }, { name: 'v2-auth-agent' }] });
  else if (route === '/v2/api/model')
    send(res, 200, {
      data: [{ providerID: 'v2-auth', modelID: 'v2-auth-model', name: 'V2 auth model', settings: {} }],
    });
  else if (route === '/global/health') send(res, 200, { healthy: true, version: 'auth-fixture' });
  else if (route === '/heartbeat') send(res, 200, true);
  else if (route === '/path') send(res, 200, { directory: url.searchParams.get('directory'), worktree: '/tmp' });
  else if (route === '/agent')
    send(res, 200, [
      { name: 'build', mode: 'primary' },
      { name: 'auth-agent', mode: 'all' },
    ]);
  else if (route === '/provider')
    send(res, 200, {
      all: [
        {
          id: 'auth-provider',
          name: 'Auth provider',
          key: 'fixture-provider-only',
          options: {},
          models: {
            'auth-model': { name: 'Auth model', api: { id: 'auth-model', url: `http://${req.headers.host}/__llm/v1` } },
          },
        },
      ],
    });
  else if (route === '/session' && req.method === 'POST') {
    const id = `ses_auth_${++serial}`;
    const session = { id, directory: url.searchParams.get('directory'), projectID: 'project_auth' };
    sessions.set(id, session);
    send(res, 200, session);
  } else if (route === '/session/status') send(res, 200, {});
  else if (/^\/session\/[^/]+$/.test(route)) {
    const session = sessions.get(route.split('/')[2]);
    send(res, session ? 200 : 404, session ?? {});
  } else if (route === '/event') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'access-control-allow-origin': '*',
    });
    writeEvent(res, 'server.connected', {});
    req.on('close', () => streams.delete(res));
  } else if (route.endsWith('/prompt_async')) {
    const sid = route.split('/')[2];
    const body = JSON.parse((await readBody(req)) || '{}');
    if (body.parts?.some(part => part.text?.includes('V1-QUESTION'))) {
      const id = `question_${sid}`;
      const request = {
        id,
        sessionID: sid,
        questions: [
          {
            header: 'Choice',
            question: 'Pick one',
            options: [
              { label: 'A', description: 'First' },
              { label: 'B', description: 'Second' },
            ],
            multiple: false,
            custom: true,
          },
          {
            header: 'Multiple',
            question: 'Pick several',
            options: [
              { label: 'X', description: '' },
              { label: 'Y', description: '' },
            ],
            multiple: true,
            custom: false,
          },
        ],
      };
      send(res, 204, '');
      setTimeout(() => {
        questions.set(id, request);
        emit('question.asked', request);
      }, 30);
      return true;
    }
    if (body.parts?.some(part => part.text === 'SECURITY-ERROR')) {
      send(res, 204, '');
      setTimeout(() => {
        const echoed = JSON.stringify({ password: ' fixture-密码🔐 ', apiKey: 'fixture-provider-only' });
        emit('session.error', {
          sessionID: sid,
          error: { name: echoed, data: { message: encodeURIComponent(echoed), responseBody: echoed, statusCode: 401 } },
        });
      }, 30);
      return true;
    }
    if (body.parts?.some(part => part.text === 'RECOVERY-CHILD-TASK')) {
      const session = sessions.get(sid);
      session.model = body.model ?? null;
      session.attempts = (session.attempts ?? 0) + 1;
      send(res, 204, '');
      setTimeout(() => {
        const message = `msg_${sid}_${session.attempts}`;
        emit('message.updated', { sessionID: sid, info: { id: `user_${message}`, role: 'user' } });
        emit('message.part.updated', {
          sessionID: sid,
          part: { id: `user_part_${message}`, messageID: `user_${message}`, type: 'text', text: 'RECOVERY-USER-ECHO' },
        });
        const good = body.model?.providerID === 'auth-provider' && body.model?.modelID === 'auth-model';
        emit('message.updated', {
          sessionID: sid,
          info: {
            id: message,
            role: 'assistant',
            providerID: good ? 'auth-provider' : 'failed-provider',
            modelID: good ? 'auth-model' : 'failed-model',
            ...(!good
              ? {
                  error: {
                    name: 'APIError',
                    data: {
                      message: 'Unable to connect',
                      isRetryable: true,
                      metadata: { url: 'http://private.invalid' },
                    },
                  },
                }
              : {}),
          },
        });
        if (good)
          emit('message.part.updated', {
            sessionID: sid,
            part: { id: `part_${message}`, messageID: message, type: 'text', text: 'RECOVERY-CHILD-DONE' },
          });
        emit('session.idle', { sessionID: sid });
      }, 30);
      return true;
    }
    const id = `per_${sid}`;
    const permission = { id, sessionID: sid, permission: 'edit', patterns: ['fixture.txt'], always: [] };
    send(res, 204, '');
    setTimeout(() => {
      const message = `msg_progress_${sid}_${++messageSerial}`;
      emit('message.updated', { sessionID: sid, info: { id: message, role: 'assistant' } });
      emit('message.part.updated', {
        sessionID: sid,
        part: { id: `reason_${message}`, messageID: message, type: 'reasoning', text: 'V1-AUTH-THINKING' },
      });
      setTimeout(
        () =>
          emit('message.part.updated', {
            sessionID: sid,
            part: {
              id: `tool_${message}`,
              messageID: message,
              type: 'tool',
              callID: `call_${message}`,
              tool: 'read',
              state: { status: 'running', input: { filePath: 'fixture.txt' } },
            },
          }),
        400,
      );
      setTimeout(() => {
        pending.set(id, permission);
        emit('permission.asked', permission);
      }, 800);
    }, 30);
  } else if (route === '/question') send(res, 200, [...questions.values()]);
  else if (/^\/question\/[^/]+\/(reply|reject)$/.test(route)) {
    const [, , rawId, action] = route.split('/');
    const id = decodeURIComponent(rawId);
    const question = questions.get(id);
    const body = JSON.parse((await readBody(req)) || '{}');
    questions.delete(id);
    send(res, 200, !!question);
    if (question) {
      requests.push({ question: id, action, answers: body.answers });
      emit(action === 'reply' ? 'question.replied' : 'question.rejected', {
        sessionID: question.sessionID,
        requestID: id,
      });
      setTimeout(() => complete(question.sessionID), 30);
    }
  } else if (route === '/permission') send(res, 200, [...pending.values()]);
  else if (/^\/permission\/[^/]+\/reply$/.test(route)) {
    const id = decodeURIComponent(route.split('/')[2]);
    const permission = pending.get(id);
    await readBody(req);
    pending.delete(id);
    send(res, 204, '');
    if (permission) {
      emit('permission.replied', { sessionID: permission.sessionID, requestID: id });
      setTimeout(() => complete(permission.sessionID), 30);
    }
  } else if (route.endsWith('/abort')) {
    send(res, 204, '');
    emit('session.idle', { sessionID: route.split('/')[2] });
  } else send(res, 404, {});
  return true;
}
