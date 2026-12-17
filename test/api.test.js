'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../src/app');

const ADMIN_NICK = 'Admin';
const ADMIN_PIN = '2468';
let dataDir;
let server;
let baseUrl;
let db;
let app;

function makeClient() {
  let cookie = '';
  return async function client(urlPath, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.cookie = cookie;
    const res = await fetch(baseUrl + urlPath, { ...options, headers });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (setCookies.length) {
      const raw = setCookies[0];
      cookie = raw.startsWith('forja_session=;') ? '' : raw.split(';')[0];
    }
    return res;
  };
}

async function jsonRequest(client, urlPath, method, body) {
  return client(urlPath, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forja-test-'));
  ({ app, db } = createApp({ dataDir, adminNick: ADMIN_NICK, adminPin: ADMIN_PIN }));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('catálogo inicial sembrado con los 3 addons y descarga válida', async () => {
  const client = makeClient();
  const res = await fetch(baseUrl + '/api/addons');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.addons.length, 3);
  const blacaun = data.addons.find((a) => a.title.includes('Blacaun'));
  assert.ok(blacaun);
  assert.ok(blacaun.coverUrl);

  const download = await client('/api/addons/' + blacaun.id + '/download');
  assert.equal(download.status, 200);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.equal(bytes.subarray(0, 2).toString(), 'PK');

  const cover = await client('/api/addons/' + blacaun.id + '/cover');
  assert.equal(cover.status, 200);
  assert.equal(cover.headers.get('content-type'), 'image/png');
});

test('registro, validaciones, sesión, logout y login', async () => {
  const client = makeClient();

  let res = await jsonRequest(client, '/api/register', 'POST', { nickname: 'A', pin: '1234' });
  assert.equal(res.status, 400);
  res = await jsonRequest(client, '/api/register', 'POST', { nickname: 'kid1', pin: '12' });
  assert.equal(res.status, 400);

  res = await jsonRequest(client, '/api/register', 'POST', { nickname: 'kid1', pin: '1234' });
  assert.equal(res.status, 201);
  let data = await res.json();
  assert.equal(data.user.nickname, 'kid1');
  assert.equal(data.user.role, 'user');

  res = await jsonRequest(client, '/api/register', 'POST', { nickname: 'KID1', pin: '9999' });
  assert.equal(res.status, 409);

  res = await client('/api/me');
  data = await res.json();
  assert.equal(data.user.nickname, 'kid1');

  res = await jsonRequest(client, '/api/logout', 'POST');
  assert.equal(res.status, 200);
  res = await client('/api/me');
  data = await res.json();
  assert.equal(data.user, null);

  res = await jsonRequest(client, '/api/login', 'POST', { nickname: 'kid1', pin: '0000' });
  assert.equal(res.status, 401);
  res = await jsonRequest(client, '/api/login', 'POST', { nickname: 'KID1', pin: '1234' });
  assert.equal(res.status, 200);
});

test('subida de addon con portada, descarga, búsqueda y validaciones', async () => {
  const client = makeClient();
  let res = await jsonRequest(client, '/api/login', 'POST', { nickname: 'kid1', pin: '1234' });
  assert.equal(res.status, 200);

  const coverBuf = fs.readFileSync(path.join(__dirname, '..', 'seed', 'covers', 'blackout.png'));
  const form = new FormData();
  form.append('title', 'Addon de prueba');
  form.append('version', '1.2.3');
  form.append('tag', 'Pruebas');
  form.append('description', 'Un addon para los tests');
  form.append('file', new Blob([Buffer.from('PK\x03\x04contenido-falso')]), 'Mi_Addon.mcaddon');
  form.append('cover', new Blob([coverBuf], { type: 'image/png' }), 'portada.png');
  res = await client('/api/addons', { method: 'POST', body: form });
  assert.equal(res.status, 201);
  const created = (await res.json()).addon;
  assert.equal(created.title, 'Addon de prueba');
  assert.equal(created.author.nickname, 'kid1');
  assert.ok(created.coverUrl);

  res = await client('/api/addons/' + created.id + '/download');
  assert.equal(res.status, 200);
  assert.equal(Buffer.from(await res.arrayBuffer()).toString(), 'PK\x03\x04contenido-falso');

  res = await fetch(baseUrl + '/api/addons?q=prueba');
  const found = (await res.json()).addons;
  assert.ok(found.some((a) => a.id === created.id));

  res = await client('/api/users/kid1');
  const profile = await res.json();
  assert.equal(profile.user.nickname, 'kid1');
  assert.ok(profile.addons.some((a) => a.id === created.id));

  // Archivo que no es zip
  const badForm = new FormData();
  badForm.append('title', 'Falso');
  badForm.append('file', new Blob([Buffer.from('no es un zip')]), 'falso.mcaddon');
  res = await client('/api/addons', { method: 'POST', body: badForm });
  assert.equal(res.status, 400);

  // Extensión no permitida
  const badExt = new FormData();
  badExt.append('title', 'Ext');
  badExt.append('file', new Blob([Buffer.from('PK\x03\x04')]), 'falso.txt');
  res = await client('/api/addons', { method: 'POST', body: badExt });
  assert.equal(res.status, 400);

  // Sin sesión
  const anon = makeClient();
  const noAuth = new FormData();
  noAuth.append('title', 'Anon');
  noAuth.append('file', new Blob([Buffer.from('PK\x03\x04')]), 'anon.mcaddon');
  res = await anon('/api/addons', { method: 'POST', body: noAuth });
  assert.equal(res.status, 401);
});

test('me gusta y comentarios con permisos', async () => {
  const kid1 = makeClient();
  const kid2 = makeClient();
  await jsonRequest(kid1, '/api/login', 'POST', { nickname: 'kid1', pin: '1234' });
  await jsonRequest(kid2, '/api/register', 'POST', { nickname: 'kid2', pin: '5678' });

  const addonsRes = await fetch(baseUrl + '/api/addons');
  const target = (await addonsRes.json()).addons.find((a) => a.title === 'Addon de prueba');
  assert.ok(target);

  let res = await jsonRequest(kid1, '/api/addons/' + target.id + '/like', 'POST');
  let data = await res.json();
  assert.deepEqual(data, { liked: true, likes: 1 });
  res = await jsonRequest(kid1, '/api/addons/' + target.id + '/like', 'POST');
  data = await res.json();
  assert.deepEqual(data, { liked: false, likes: 0 });

  res = await jsonRequest(kid1, '/api/addons/' + target.id + '/comments', 'POST', { body: '¡Qué guapo!' });
  assert.equal(res.status, 201);
  const comment = (await res.json()).comment;

  res = await kid2('/api/addons/' + target.id);
  data = await res.json();
  assert.equal(data.comments.length, 1);
  assert.equal(data.comments[0].author.nickname, 'kid1');

  // kid2 no puede borrar el comentario de kid1
  res = await kid2('/api/comments/' + comment.id, { method: 'DELETE' });
  assert.equal(res.status, 403);

  // kid1 sí puede borrar su comentario
  res = await kid1('/api/comments/' + comment.id, { method: 'DELETE' });
  assert.equal(res.status, 200);

  // Comentario vacío rechazado
  res = await jsonRequest(kid1, '/api/addons/' + target.id + '/comments', 'POST', { body: '   ' });
  assert.equal(res.status, 400);
});

test('chat de comunidad y moderación', async () => {
  const kid1 = makeClient();
  const kid2 = makeClient();
  const admin = makeClient();
  await jsonRequest(kid1, '/api/login', 'POST', { nickname: 'kid1', pin: '1234' });
  await jsonRequest(kid2, '/api/login', 'POST', { nickname: 'kid2', pin: '5678' });
  await jsonRequest(admin, '/api/login', 'POST', { nickname: ADMIN_NICK, pin: ADMIN_PIN });

  const anon = makeClient();
  let res = await anon('/api/chat');
  assert.equal(res.status, 401);

  res = await jsonRequest(kid1, '/api/chat', 'POST', { body: 'Hola a todos' });
  assert.equal(res.status, 201);
  const msg = (await res.json()).message;

  res = await jsonRequest(kid2, '/api/chat', 'GET');
  assert.equal(res.status, 200);
  let data = await res.json();
  assert.equal(data.messages.length, 1);
  assert.equal(data.messages[0].body, 'Hola a todos');

  // kid2 no puede borrar el mensaje de kid1
  res = await kid2('/api/chat/' + msg.id, { method: 'DELETE' });
  assert.equal(res.status, 403);

  // admin sí puede
  res = await admin('/api/chat/' + msg.id, { method: 'DELETE' });
  assert.equal(res.status, 200);
  res = await jsonRequest(kid2, '/api/chat', 'GET');
  data = await res.json();
  assert.equal(data.messages.length, 0);
});

test('solo autor o admin pueden borrar un addon', async () => {
  const kid2 = makeClient();
  const admin = makeClient();
  await jsonRequest(kid2, '/api/login', 'POST', { nickname: 'kid2', pin: '5678' });
  await jsonRequest(admin, '/api/login', 'POST', { nickname: ADMIN_NICK, pin: ADMIN_PIN });

  const list = (await (await fetch(baseUrl + '/api/addons')).json()).addons;
  const target = list.find((a) => a.title === 'Addon de prueba');
  assert.ok(target);

  let res = await kid2('/api/addons/' + target.id, { method: 'DELETE' });
  assert.equal(res.status, 403);

  res = await admin('/api/addons/' + target.id, { method: 'DELETE' });
  assert.equal(res.status, 200);

  res = await fetch(baseUrl + '/api/addons/' + target.id + '/download');
  assert.equal(res.status, 404);
});
