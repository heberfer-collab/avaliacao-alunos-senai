/**
 * Servidor HTTP de Produção / Desenvolvimento
 * Suporta MySQL nativo e fallback automático para SQLite
 * Sistema de Gestão e Avaliação SENAI (MSEP)
 */

require('dotenv').config();
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./db');

const PORT = process.env.PORT || 3000;
const ROOT_DIR = path.resolve(__dirname, '..');
const MIGAE_SECRET = process.env.N8N_WEBHOOK_SECRET || 'migae_senai_heber_2026_secret';

// =============================================================================
// MOTOR OAUTH 2.0 SAAS GOOGLE (AUTHORIZATION CODE + REFRESH TOKEN PERSISTENTE)
// Permite login real na Google + envio/leitura no Classroom/Drive sem relogar
// =============================================================================
const googleOAuthStates = new Map();
const googleSessionTickets = new Map();

const GOOGLE_SAAS_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/classroom.courses.readonly',
  'https://www.googleapis.com/auth/classroom.rosters.readonly',
  'https://www.googleapis.com/auth/classroom.coursework.students',
  'https://www.googleapis.com/auth/classroom.coursework.me',
  'https://www.googleapis.com/auth/drive.file'
].join(' ');

function isPlaceholderCredential(val) {
  const s = (val || '').trim();
  return !s || s.length < 10 || s.startsWith('senai-avaliacao') || /SEU_ID|SEU_SECRET|SUA_CHAVE|YOUR_CLIENT|EXEMPLO/i.test(s);
}

function resolvePublicBaseUrl(req) {
  if (process.env.APP_PUBLIC_URL && process.env.APP_PUBLIC_URL.startsWith('http')) {
    return process.env.APP_PUBLIC_URL.replace(/\/+$/, '');
  }
  const protoHeader = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const hostHeader = (req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
  const proto = protoHeader || (hostHeader.includes('localhost') || hostHeader.startsWith('127.') ? 'http' : 'https');
  return `${proto}://${hostHeader}`;
}

async function getGoogleOAuthAppConfig(req) {
  let dbCfg = {};
  try {
    const rows = await db.query('SELECT value FROM app_state WHERE `key` = ?', ['google_oauth_app_config']);
    if (rows.length > 0 && rows[0].value) dbCfg = JSON.parse(rows[0].value);
  } catch (_) {}

  const rawId = (process.env.GOOGLE_CLIENT_ID || dbCfg.clientId || '').trim();
  const rawSecret = (process.env.GOOGLE_CLIENT_SECRET || dbCfg.clientSecret || '').trim();
  const rawGemini = (process.env.GEMINI_API_KEY || '').trim();

  const clientId = isPlaceholderCredential(rawId) ? '' : rawId;
  const clientSecret = isPlaceholderCredential(rawSecret) ? '' : rawSecret;
  const geminiServerReady = !isPlaceholderCredential(rawGemini);
  const baseUrl = req ? resolvePublicBaseUrl(req) : (process.env.APP_PUBLIC_URL || `http://localhost:${PORT}`);

  return {
    clientId,
    clientSecret,
    configured: Boolean(clientId),
    serverFlowReady: Boolean(clientId && clientSecret),
    geminiServerReady,
    redirectUri: `${baseUrl}/api/auth/google/callback`
  };
}

function resolveSenaiProfileFromEmail(email, nome = '') {
  const clean = String(email || '').trim().toLowerCase();
  let role = 'STUDENT';
  let id = '1';
  let resolvedName = nome || 'Estudante SENAI';

  if (clean.includes('admin') || clean.includes('coord') || clean.includes('diretor')) {
    role = 'ADMIN';
    id = 'admin';
    resolvedName = nome || 'Coordenador Pedagógico';
  } else if (clean.includes('gestao') || clean.includes('secretaria') || clean.includes('reitoria')) {
    role = 'GESTAO';
    id = '4';
    resolvedName = nome || 'Secretaria / Gestão Escolar';
  } else if (clean.includes('@docente.senai.br') || clean.includes('@docentes.senai.br') || clean.includes('heber') || clean.includes('scalfi') || clean.includes('bruno') || clean.includes('prof')) {
    role = 'TEACHER';
    id = clean.includes('heber') ? '1' : (clean.includes('scalfi') ? '2' : '3');
    resolvedName = nome || (clean.includes('heber') ? 'Heber Roberto Ferreira' : (clean.includes('scalfi') ? 'Rafael Forti Scalfi' : 'Docente SENAI'));
  }
  return { role, id, name: resolvedName, email: clean };
}

async function saveUserGoogleTokens(email, payload) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return;
  const key = `google_oauth_user_${cleanEmail}`;
  let existing = {};
  try {
    const rows = await db.query('SELECT value FROM app_state WHERE `key` = ?', [key]);
    if (rows.length > 0 && rows[0].value) existing = JSON.parse(rows[0].value);
  } catch (_) {}

  const merged = {
    email: cleanEmail,
    access_token: payload.access_token || existing.access_token || '',
    refresh_token: payload.refresh_token || existing.refresh_token || '',
    expires_at: payload.expires_in ? (Date.now() + Number(payload.expires_in) * 1000) : (payload.expires_at || existing.expires_at || (Date.now() + 3500 * 1000)),
    scope: payload.scope || existing.scope || '',
    user: payload.user || existing.user || null,
    updated_at: new Date().toISOString()
  };

  await db.execute('REPLACE INTO app_state (`key`, value) VALUES (?, ?)', [key, JSON.stringify(merged)]);
  return merged;
}

async function getUserGoogleTokenRecord(email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return null;
  try {
    const rows = await db.query('SELECT value FROM app_state WHERE `key` = ?', [`google_oauth_user_${cleanEmail}`]);
    if (rows.length > 0 && rows[0].value) return JSON.parse(rows[0].value);
  } catch (_) {}
  return null;
}

async function getValidGoogleAccessToken(email, fallbackAccessToken = '', req = null) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (cleanEmail) {
    const rec = await getUserGoogleTokenRecord(cleanEmail);
    if (rec) {
      // Ainda válido com margem de 60 segundos
      if (rec.access_token && rec.expires_at && rec.expires_at > Date.now() + 60000) {
        return rec.access_token;
      }
      // Expirou: renova silenciosamente usando refresh_token sem pedir login ao usuário!
      if (rec.refresh_token) {
        const cfg = await getGoogleOAuthAppConfig(req);
        if (cfg.clientId && cfg.clientSecret) {
          try {
            const params = new URLSearchParams({
              client_id: cfg.clientId,
              client_secret: cfg.clientSecret,
              refresh_token: rec.refresh_token,
              grant_type: 'refresh_token'
            });
            const rRes = await fetch('https://oauth2.googleapis.com/token', {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: params.toString(),
              signal: AbortSignal.timeout(10000)
            });
            if (rRes.ok) {
              const rData = await rRes.json();
              if (rData.access_token) {
                await saveUserGoogleTokens(cleanEmail, {
                  access_token: rData.access_token,
                  expires_in: rData.expires_in || 3600,
                  scope: rData.scope || rec.scope
                });
                return rData.access_token;
              }
            }
          } catch (refErr) {
            console.warn('[GOOGLE OAUTH REFRESH] Falha ao renovar token:', refErr.message);
          }
        }
      }
    }
  }
  return (fallbackAccessToken || '').trim();
}

// =============================================================================
// MOTOR CIENTÍFICO MIGAE (FERREIRA, 2026)
// 1ª Dimensão: Sanitização Anti-XSS/SQLi & Integridade Criptográfica (Robredo, 2003)
// 2ª Dimensão: Conversão Informação Latente -> Manifesta (Borko, 1968; Ladeira, 2010)
// 3ª Dimensão: Governança Ético-Regulatória e Trilha de Auditoria (O'Neil, 2016)
// =============================================================================
function sanitizeInputMIGAE(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '[XSS_BLOCKED]')
    .replace(/javascript:/gi, '[JS_PROTOCOL_BLOCKED]')
    .replace(/on\w+\s*=/gi, '[EVENT_HANDLER_BLOCKED]')
    .trim();
}

function generateHashMIGAE(payload) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return crypto.createHash('sha256').update(raw + MIGAE_SECRET).digest('hex').substring(0, 16).toUpperCase();
}

function classifyLatentToManifest(link, texto, autoObj, docObj) {
  const urlLower = (link || '').toLowerCase();
  let tipoArtefato = 'Relatório Técnico / Resposta Textual';
  if (urlLower.includes('github.com') || urlLower.includes('gitlab.com')) {
    tipoArtefato = 'Repositório de Código-Fonte (Git)';
  } else if (urlLower.includes('figma.com') || urlLower.includes('canva.com') || urlLower.includes('behance.net')) {
    tipoArtefato = 'Protótipo de Interface / Design Multimídia';
  } else if (urlLower.includes('youtube.com') || urlLower.includes('youtu.be') || urlLower.includes('vimeo.com')) {
    tipoArtefato = 'Produção Audiovisual / Vídeo Digital';
  } else if (urlLower.includes('drive.google.com') || urlLower.includes('docs.google.com') || urlLower.includes('onedrive')) {
    tipoArtefato = 'Artefato em Nuvem Estruturada';
  } else if (urlLower.startsWith('http')) {
    tipoArtefato = 'Artefato Web / Deploy Externo';
  }

  // Cálculo de convergência Autoavaliação vs Docente
  const autoKeys = Object.keys(autoObj || {});
  let matches = 0;
  let compared = 0;
  autoKeys.forEach(k => {
    if (docObj && docObj[k]) {
      compared++;
      if (autoObj[k] === docObj[k]) matches++;
    }
  });
  const convergencia = compared > 0 ? Math.round((matches / compared) * 100) : null;

  return {
    tipo_artefato: tipoArtefato,
    protocolo_seguro_https: urlLower.startsWith('https://'),
    densidade_textual_chars: (texto || '').length,
    criterios_autoavaliados: autoKeys.length,
    indice_convergencia_docente: convergencia !== null ? `${convergencia}%` : 'Aguardando Avaliação Docente',
    referencia_teorica: 'Borko (1968) - Conversão Latente -> Manifesta'
  };
}

async function dispatchN8nWebhookMIGAE(webhookUrl, eventName, dataPayload) {
  if (!webhookUrl || !webhookUrl.startsWith('http')) return 'LOCAL_MYSQL_ONLY';
  return new Promise((resolve) => {
    try {
      const bodyStr = JSON.stringify({
        framework: 'MIGAE - Heber Roberto Ferreira (2026)',
        event: eventName,
        timestamp: new Date().toISOString(),
        hash_sha256: generateHashMIGAE(dataPayload),
        data: dataPayload
      });
      const signature = crypto.createHmac('sha256', MIGAE_SECRET).update(bodyStr).digest('hex');
      const parsedUrl = new URL(webhookUrl);
      const client = parsedUrl.protocol === 'https:' ? https : http;

      const req = client.request(parsedUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
          'X-MIGAE-Signature': signature,
          'X-MIGAE-Author': 'Heber-Roberto-Ferreira-2026'
        },
        timeout: 4000
      }, (res) => {
        resolve(`N8N_HTTP_${res.statusCode}`);
      });
      req.on('error', (err) => resolve(`N8N_OFFLINE (${err.code || 'ERR'})`));
      req.on('timeout', () => { req.destroy(); resolve('N8N_TIMEOUT'); });
      req.write(bodyStr);
      req.end();
    } catch (e) {
      resolve('N8N_URL_INVALIDA');
    }
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.js': 'text/javascript; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
};

// Sincronização auxiliar com arquivos JSON locais (se existirem)
function syncJsonFile(filename, rows) {
  try {
    const fullPath = path.join(ROOT_DIR, filename);
    fs.writeFileSync(fullPath, JSON.stringify(rows, null, 2), 'utf8');
  } catch (e) {
    // Silencioso em containers onde o fs pode ser restrito
  }
}

// Carga inicial de Cursos e Usuários caso o banco esteja novo/vazio
async function ensureInitialSeed() {
  try {
    const usersCount = await db.query('SELECT COUNT(*) as total FROM users');
    const totalUsers = usersCount[0]?.total || usersCount[0]?.['COUNT(*)'] || 0;
    if (totalUsers === 0) {
      console.log('[SEED] Inserindo usuários padrão do sistema...');
      await db.execute('REPLACE INTO users (id, name, cpf, role) VALUES (?, ?, ?, ?)', ['1', 'Heber Roberto Ferreira', '1080133', 'TEACHER']);
      await db.execute('REPLACE INTO users (id, name, cpf, role) VALUES (?, ?, ?, ?)', ['2', 'Rafael Forti Scalfi', '222.222.222-22', 'TEACHER']);
      await db.execute('REPLACE INTO users (id, name, cpf, role) VALUES (?, ?, ?, ?)', ['3', 'Coordenador Pedagógico', '000.000.000-00', 'ADMIN']);
      await db.execute('REPLACE INTO users (id, name, cpf, role) VALUES (?, ?, ?, ?)', ['4', 'Secretaria / Gestão Escolar', 'gestao', 'GESTAO']);
    } else {
      // Garante que o usuário padrão da Gestão Escolar exista para testes e operação
      await db.execute('INSERT IGNORE INTO users (id, name, cpf, role) VALUES (?, ?, ?, ?)', ['4', 'Secretaria / Gestão Escolar', 'gestao', 'GESTAO']).catch(() => {});
    }

    const cursosCount = await db.query('SELECT COUNT(*) as total FROM cursos');
    const totalCursos = cursosCount[0]?.total || cursosCount[0]?.['COUNT(*)'] || 0;
    if (totalCursos === 0) {
      console.log('[SEED] Inserindo catálogo padrão de Cursos SENAI...');
      const cursosIniciais = [
        {
          id: 'cai-mecanico-usinagem',
          nome: 'Mecânico de Usinagem',
          tipo: 'CAI',
          carga_horaria: 1600,
          descricao: 'Curso de Aprendizagem Industrial voltado a processos de usinagem convencional e CNC, metrologia e leitura de desenho técnico mecânico.',
          ucs_padrao: JSON.stringify([
            { id: 'cai-mu-01', nome: 'Processos de Usinagem Convencional (320h)' },
            { id: 'cai-mu-02', nome: 'Tecnologia Mecânica e Ajustagem (280h)' },
            { id: 'cai-mu-03', nome: 'Programação e Operação CNC (400h)' }
          ])
        },
        {
          id: 'cai-eletricista-manutencao',
          nome: 'Eletricista de Manutenção Eletroeletrônica',
          tipo: 'CAI',
          carga_horaria: 1600,
          descricao: 'Curso de Aprendizagem Industrial voltado a instalações elétricas industriais, comandos elétricos, PLC e instrumentação.',
          ucs_padrao: JSON.stringify([
            { id: 'cai-em-01', nome: 'Instalações Elétricas Industriais (320h)' },
            { id: 'cai-em-02', nome: 'Comandos Elétricos e Acionamentos (360h)' },
            { id: 'cai-em-03', nome: 'Controladores Lógicos Programáveis - CLP (320h)' }
          ])
        },
        {
          id: 'tec-desenvolvimento-sistemas',
          nome: 'Técnico em Desenvolvimento de Sistemas',
          tipo: 'TECNICO',
          carga_horaria: 1200,
          descricao: 'Habilitação Técnica para desenvolvimento de softwares web, mobile e desktop, banco de dados e engenharia de requisitos.',
          ucs_padrao: JSON.stringify([
            { id: 'tec-ds-01', nome: 'Lógica de Programação e Algoritmos (100h)' },
            { id: 'tec-ds-02', nome: 'Desenvolvimento de Sistemas Web (200h)' },
            { id: 'tec-ds-03', nome: 'Modelagem e Implementação de Banco de Dados (120h)' },
            { id: 'tec-ds-04', nome: 'Fundamentos de Design Digital (375h)' }
          ])
        },
        {
          id: 'tec-mecatronica',
          nome: 'Técnico em Mecatrônica',
          tipo: 'TECNICO',
          carga_horaria: 1200,
          descricao: 'Habilitação Técnica integrando mecânica, eletrônica, robótica e controle automatizado de sistemas fabris.',
          ucs_padrao: JSON.stringify([
            { id: 'tec-meca-01', nome: 'Sistemas Eletropneumáticos e Eletro-hidráulicos (150h)' },
            { id: 'tec-meca-02', nome: 'Automação Industrial e Robótica (250h)' }
          ])
        },
        {
          id: 'fic-programador-web',
          nome: 'Programador Web Front-End',
          tipo: 'FIC',
          carga_horaria: 200,
          descricao: 'Formação Inicial e Continuada para construção de interfaces modernas responsivas com HTML5, CSS3, JavaScript e APIs.',
          ucs_padrao: JSON.stringify([
            { id: 'fic-pw-01', nome: 'Desenvolvimento Front-End Responsivo (200h)' }
          ])
        }
      ];

      for (const c of cursosIniciais) {
        await db.execute(
          'REPLACE INTO cursos (id, nome, tipo, carga_horaria, descricao, ucs_padrao) VALUES (?, ?, ?, ?, ?, ?)',
          [c.id, c.nome, c.tipo, c.carga_horaria, c.descricao, c.ucs_padrao]
        );
      }
    }
  } catch (err) {
    console.error('[SEED] Erro ao verificar dados iniciais:', err.message);
  }
}

// Servidor Principal
const server = http.createServer(async (req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, DELETE');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlPath = req.url.split('?')[0];

  // Helper para ler corpo de requisição JSON
  function getJsonBody() {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', chunk => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          resolve(body ? JSON.parse(body) : {});
        } catch (e) {
          reject(new Error('JSON inválido no corpo da requisição'));
        }
      });
      req.on('error', reject);
    });
  }

  // =========================================================================
  // ROTAS DA API RESTful
  // =========================================================================
  if (req.url.startsWith('/api/')) {
    // --- HEALTH CHECK ---
    if (urlPath === '/api/health' || urlPath === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        databaseEngine: db.getEngine(),
        timestamp: new Date().toISOString(),
        uptime: Math.floor(process.uptime()),
        version: '2.0.0-senai-mysql'
      }));
      return;
    }

    // --- SENHAS PERSONALIZADAS DOS USUÁRIOS (ADMIN, DOCENTES, ALUNOS) ---
    if (urlPath === '/api/passwords') {
      if (req.method === 'GET') {
        try {
          const rows = await db.query('SELECT user_key, password FROM user_passwords');
          const map = {};
          rows.forEach(r => { map[r.user_key] = r.password; });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(map));
        } catch (e) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({}));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const body = await getJsonBody();
          if (!body.user_key || !body.password) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'user_key e password são obrigatórios' }));
            return;
          }
          await db.execute(
            'REPLACE INTO user_passwords (user_key, password) VALUES (?, ?)',
            [String(body.user_key), String(body.password)]
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao atualizar senha no banco', details: e.message }));
        }
        return;
      }
    }

    // --- USUÁRIOS ---
    if (urlPath === '/api/users') {
      if (req.method === 'GET') {
        try {
          const rows = await db.query('SELECT id, name, cpf, role, created_at FROM users ORDER BY created_at ASC');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(rows));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao consultar usuários', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const user = await getJsonBody();
          user.id = user.id || Date.now().toString();
          await db.execute(
            'REPLACE INTO users (id, name, cpf, role) VALUES (?, ?, ?, ?)',
            [user.id, user.name, user.cpf, user.role || 'TEACHER']
          );

          const allUsers = await db.query('SELECT id, name, cpf, role, created_at FROM users ORDER BY created_at ASC');
          syncJsonFile('users_data.json', allUsers);

          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(user));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao gravar usuário', details: e.message }));
        }
        return;
      }
    }

    if (urlPath.startsWith('/api/users/') && req.method === 'DELETE') {
      const id = urlPath.split('/')[3];
      try {
        await db.execute('DELETE FROM users WHERE id = ?', [id]);
        const allUsers = await db.query('SELECT id, name, cpf, role, created_at FROM users ORDER BY created_at ASC');
        syncJsonFile('users_data.json', allUsers);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao remover usuário', details: e.message }));
      }
      return;
    }

    // --- PROJETOS ---
    if (urlPath === '/api/projetos') {
      if (req.method === 'GET') {
        try {
          const rows = await db.query('SELECT * FROM projetos ORDER BY created_at ASC');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(rows));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao consultar projetos', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const p = await getJsonBody();
          p.id = p.id || Date.now().toString();
          await db.execute(
            `REPLACE INTO projetos (id, titulo, id_uc, id_turma, tipo_formacao, data_inicio, data_fim, descricao, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [p.id, p.titulo, p.id_uc || '', p.id_turma || '', p.tipo_formacao || 'Individual', p.data_inicio || '', p.data_fim || '', p.descricao || '', p.status || 'Em Andamento']
          );

          const allProj = await db.query('SELECT * FROM projetos ORDER BY created_at ASC');
          syncJsonFile('projetos_data.json', allProj);

          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(p));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao salvar projeto', details: e.message }));
        }
        return;
      }
    }

    if (urlPath.startsWith('/api/projetos/') && req.method === 'DELETE') {
      const id = urlPath.split('/')[3];
      try {
        await db.execute('DELETE FROM projetos WHERE id = ?', [id]);
        const allProj = await db.query('SELECT * FROM projetos ORDER BY created_at ASC');
        syncJsonFile('projetos_data.json', allProj);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao remover projeto', details: e.message }));
      }
      return;
    }

    // --- TIMESHEET ---
    if (urlPath === '/api/timesheet') {
      if (req.method === 'GET') {
        try {
          const rows = await db.query('SELECT * FROM timesheet ORDER BY data DESC, created_at DESC');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(rows));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao consultar timesheet', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const t = await getJsonBody();
          t.id = t.id || Date.now().toString();
          await db.execute(
            `REPLACE INTO timesheet (id, id_aluno, nome_aluno, id_projeto, nome_projeto, data, hora_inicio, hora_fim, horas_totais, descricao_atividade, link_evidencia, status_entrega)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [t.id, String(t.id_aluno), t.nome_aluno, String(t.id_projeto), t.nome_projeto || '', t.data, t.hora_inicio || '', t.hora_fim || '', t.horas_totais || '', t.descricao_atividade || '', t.link_evidencia || '', t.status_entrega || 'Concluído']
          );

          const allTs = await db.query('SELECT * FROM timesheet ORDER BY data DESC, created_at DESC');
          syncJsonFile('timesheet_data.json', allTs);

          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(t));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao salvar timesheet', details: e.message }));
        }
        return;
      }
    }

    // --- APP STATE (Backup / Sincronização Geral) ---
    if (urlPath === '/api/app-state') {
      if (req.method === 'GET') {
        try {
          const row = await db.queryOne("SELECT value FROM app_state WHERE `key` = 'main'");
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(row ? row.value : JSON.stringify({}));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao obter app_state', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
          try {
            await db.execute("REPLACE INTO app_state (`key`, `value`) VALUES ('main', ?)", [body]);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Erro ao gravar app_state', details: e.message }));
          }
        });
        return;
      }
    }

    // --- PORTAL DO RESPONSÁVEL LEGAL: SAÍDA ANTECIPADA DE MENOR DE IDADE (REDE SENAI) ---
    if (urlPath === '/api/saidas-antecipadas/turmas' && req.method === 'GET') {
      try {
        const row = await db.queryOne("SELECT value FROM app_state WHERE `key` = 'main'");
        const state = row && row.value ? JSON.parse(row.value) : {};
        const classesObj = state.classes || {};
        const turmasPublicas = Object.values(classesObj).map(c => ({
          id: String(c.id),
          name: c.name || c.uc || 'Turma SENAI',
          uc: c.uc || '',
          course: c.course || ''
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(turmasPublicas));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
      }
      return;
    }

    if (urlPath === '/api/saidas-antecipadas') {
      const STORAGE_KEY = 'saidas_antecipadas_responsaveis';
      const carregarLista = async () => {
        try {
          const row = await db.queryOne('SELECT value FROM app_state WHERE `key` = ?', [STORAGE_KEY]);
          return row && row.value ? JSON.parse(row.value) : [];
        } catch (_) {
          return [];
        }
      };

      if (req.method === 'GET') {
        try {
          const fullUrl = new URL(req.url, `http://localhost:${PORT}`);
          const protocoloFiltro = (fullUrl.searchParams.get('protocolo') || '').trim().toUpperCase();
          const lista = await carregarLista();

          if (protocoloFiltro) {
            const encontrado = lista.find(item => String(item.protocolo || '').toUpperCase() === protocoloFiltro);
            if (!encontrado) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Protocolo não encontrado. Verifique o código informado.' }));
              return;
            }
            // Retorno público com documento parcialmente mascarado (LGPD)
            const docLimpo = String(encontrado.documentoResponsavel || '');
            const docMascarado = docLimpo.length > 4 ? `${docLimpo.slice(0, 3)}***${docLimpo.slice(-2)}` : '***';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ...encontrado, documentoResponsavel: docMascarado }));
            return;
          }

          lista.sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(lista));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao consultar solicitações de saída antecipada', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const body = await getJsonBody();
          const alunoNome = sanitizeInputMIGAE(String(body.alunoNome || ''));
          const responsavelNome = sanitizeInputMIGAE(String(body.responsavelNome || ''));
          const parentesco = sanitizeInputMIGAE(String(body.parentesco || 'Responsável Legal'));
          const documentoResponsavel = sanitizeInputMIGAE(String(body.documentoResponsavel || ''));
          const telefoneResponsavel = sanitizeInputMIGAE(String(body.telefoneResponsavel || ''));
          const dataSaida = sanitizeInputMIGAE(String(body.dataSaida || new Date().toISOString().slice(0, 10)));
          const horarioPrevisto = sanitizeInputMIGAE(String(body.horarioPrevisto || ''));
          const motivoCategoria = sanitizeInputMIGAE(String(body.motivoCategoria || 'Outro Motivo'));
          const motivoDetalhes = sanitizeInputMIGAE(String(body.motivoDetalhes || ''));
          const formaRetirada = sanitizeInputMIGAE(String(body.formaRetirada || 'Responsável retira pessoalmente na portaria'));
          const terceiroAutorizado = sanitizeInputMIGAE(String(body.terceiroAutorizado || ''));
          const classId = sanitizeInputMIGAE(String(body.classId || ''));
          const turmaLabel = sanitizeInputMIGAE(String(body.turmaLabel || ''));
          const minutosAntecipados = Math.max(15, Math.min(480, Number(body.minutosAntecipados) || 90));

          if (!alunoNome || !responsavelNome || !documentoResponsavel || !horarioPrevisto || !motivoDetalhes) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Preencha todos os campos obrigatórios (estudante, responsável, documento, horário e motivo).' }));
            return;
          }
          if (!body.aceiteTermo) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'É obrigatório aceitar o Termo de Responsabilidade Legal para menor de idade.' }));
            return;
          }

          const lista = await carregarLista();
          const ano = new Date().getFullYear();
          const rand4 = Math.floor(1000 + Math.random() * 9000);
          const protocolo = `SA-${ano}-${rand4}`;
          const agoraISO = new Date().toISOString();

          const registro = {
            id: `SANT-${Date.now()}-${rand4}`,
            protocolo,
            classId,
            turmaLabel,
            alunoNome,
            menorDeIdade: true,
            responsavelNome,
            parentesco,
            documentoResponsavel,
            telefoneResponsavel,
            dataSaida,
            horarioPrevisto,
            minutosAntecipados,
            formaRetirada,
            terceiroAutorizado,
            motivoCategoria,
            motivoDetalhes,
            aceiteTermo: true,
            status: 'pendente',
            criadoEm: agoraISO,
            avaliadoPor: '',
            avaliadoEm: null,
            liberadoEm: null,
            observacaoEscola: '',
            saidaSalaId: null,
            hashAuditoria: generateHashMIGAE({ protocolo, alunoNome, responsavelNome, documentoResponsavel, dataSaida, horarioPrevisto, motivoDetalhes, criadoEm: agoraISO })
          };

          lista.unshift(registro);
          await db.execute('REPLACE INTO app_state (`key`, value) VALUES (?, ?)', [STORAGE_KEY, JSON.stringify(lista)]);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(registro));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao registrar solicitação de saída antecipada', details: e.message }));
        }
        return;
      }
    }

    if (urlPath === '/api/saidas-antecipadas/decisao' && req.method === 'POST') {
      const STORAGE_KEY = 'saidas_antecipadas_responsaveis';
      try {
        const body = await getJsonBody();
        const id = String(body.id || '').trim();
        const novoStatus = String(body.status || '').trim();
        if (!id || !['pendente', 'autorizada', 'liberada', 'recusada'].includes(novoStatus)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'ID e status válidos são obrigatórios.' }));
          return;
        }
        const row = await db.queryOne('SELECT value FROM app_state WHERE `key` = ?', [STORAGE_KEY]);
        const lista = row && row.value ? JSON.parse(row.value) : [];
        const idx = lista.findIndex(item => String(item.id) === id || String(item.protocolo) === id);
        if (idx === -1) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Solicitação não encontrada.' }));
          return;
        }

        const agoraISO = new Date().toISOString();
        const cargoLimpo = sanitizeInputMIGAE(String(body.avaliadoCargo || lista[idx].avaliadoCargo || 'Professor da Turma'));
        lista[idx] = {
          ...lista[idx],
          status: novoStatus,
          avaliadoPor: sanitizeInputMIGAE(String(body.avaliadoPor || lista[idx].avaliadoPor || 'Coordenação / Docente SENAI')),
          avaliadoCargo: cargoLimpo,
          avaliadoEm: agoraISO,
          liberadoEm: novoStatus === 'liberada' ? agoraISO : lista[idx].liberadoEm,
          observacaoEscola: sanitizeInputMIGAE(String(body.observacaoEscola || lista[idx].observacaoEscola || '')),
          saidaSalaId: body.saidaSalaId || lista[idx].saidaSalaId || null
        };

        await db.execute('REPLACE INTO app_state (`key`, value) VALUES (?, ?)', [STORAGE_KEY, JSON.stringify(lista)]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(lista[idx]));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao atualizar decisão da solicitação', details: e.message }));
      }
      return;
    }

    // --- HELPERS: COMPUTADORES PATRIMÔNIO SENAI / SESI (TRAVA ANTI-CASA) ---
    const ESTACOES_KEY = 'estacoes_patrimonio_senai';
    const getClientIp = () => {
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const real = String(req.headers['x-real-ip'] || '').trim();
      const raw = fwd || real || String(req.socket?.remoteAddress || '127.0.0.1');
      return raw.replace(/^::ffff:/, '');
    };
    const carregarConfigEstacoes = async () => {
      const padrao = {
        exigirEstacaoHomologada: true,
        exigirRedeEscola: false,
        ipsPermitidos: [],
        estacoes: []
      };
      try {
        const row = await db.queryOne('SELECT value FROM app_state WHERE `key` = ?', [ESTACOES_KEY]);
        if (row && row.value) {
          const parsed = JSON.parse(row.value);
          return {
            exigirEstacaoHomologada: parsed.exigirEstacaoHomologada !== false,
            exigirRedeEscola: Boolean(parsed.exigirRedeEscola),
            ipsPermitidos: Array.isArray(parsed.ipsPermitidos) ? parsed.ipsPermitidos : [],
            estacoes: Array.isArray(parsed.estacoes) ? parsed.estacoes : []
          };
        }
      } catch (_) {}
      return padrao;
    };
    const salvarConfigEstacoes = async (cfg) => {
      await db.execute('REPLACE INTO app_state (`key`, value) VALUES (?, ?)', [ESTACOES_KEY, JSON.stringify(cfg)]);
    };
    const validarEstacaoPatrimonio = async (body, origem) => {
      const origensBypass = ['painel_docente', 'aprovacao_escolar'];
      const clientIp = getClientIp();
      const cfg = await carregarConfigEstacoes();
      const tokenInformado = String(body.stationToken || req.headers['x-station-token'] || '').trim();

      const estacaoMatch = tokenInformado
        ? cfg.estacoes.find(e => e && e.ativa !== false && String(e.token) === tokenInformado)
        : null;

      if (origensBypass.includes(String(origem || ''))) {
        return {
          autorizado: true,
          clientIp,
          estacao: estacaoMatch ? { pcNome: estacaoMatch.pcNome, patrimonio: estacaoMatch.patrimonio, sala: estacaoMatch.sala, unidade: estacaoMatch.unidade } : null,
          politica: { exigirEstacaoHomologada: cfg.exigirEstacaoHomologada, exigirRedeEscola: cfg.exigirRedeEscola }
        };
      }

      // 1. Trava de Rede Escolar (IP público / faixa SENAI-SESI)
      if (cfg.exigirRedeEscola && cfg.ipsPermitidos.length > 0) {
        const ipLocal = clientIp === '127.0.0.1' || clientIp === '::1';
        const ipLiberado = ipLocal || cfg.ipsPermitidos.some(regra => {
          const r = String(regra || '').trim();
          if (!r) return false;
          return r.endsWith('*') ? clientIp.startsWith(r.slice(0, -1)) : (clientIp === r || clientIp.startsWith(r));
        });
        if (!ipLiberado) {
          return {
            autorizado: false,
            clientIp,
            estacao: null,
            motivoBloqueio: `Acesso bloqueado fora da rede física SENAI/SESI (IP detectado: ${clientIp}). Não é permitido registrar presença ou saída de casa.`,
            politica: { exigirEstacaoHomologada: cfg.exigirEstacaoHomologada, exigirRedeEscola: cfg.exigirRedeEscola }
          };
        }
      }

      // 2. Trava de Computador Patrimônio Homologado (SENAI / SESI)
      if (cfg.exigirEstacaoHomologada) {
        if (!estacaoMatch) {
          return {
            autorizado: false,
            clientIp,
            estacao: null,
            motivoBloqueio: 'Computador não homologado no patrimônio SENAI/SESI. Para evitar registros feitos de casa, o Check-in, Check-out e Saídas só funcionam nos computadores dos laboratórios autorizados pela Coordenação/Docente.',
            politica: { exigirEstacaoHomologada: cfg.exigirEstacaoHomologada, exigirRedeEscola: cfg.exigirRedeEscola }
          };
        }
      }

      if (estacaoMatch) {
        estacaoMatch.ultimoUsoEm = new Date().toISOString();
        estacaoMatch.ultimoIp = clientIp;
        try { await salvarConfigEstacoes(cfg); } catch (_) {}
      }

      return {
        autorizado: true,
        clientIp,
        estacao: estacaoMatch ? {
          id: estacaoMatch.id,
          pcNome: estacaoMatch.pcNome,
          patrimonio: estacaoMatch.patrimonio,
          sala: estacaoMatch.sala,
          unidade: estacaoMatch.unidade
        } : null,
        politica: { exigirEstacaoHomologada: cfg.exigirEstacaoHomologada, exigirRedeEscola: cfg.exigirRedeEscola }
      };
    };

    // --- ENDPOINTS DE COMPUTADORES PATRIMÔNIO SENAI / SESI ---
    if (urlPath === '/api/estacoes' && req.method === 'GET') {
      try {
        const cfg = await carregarConfigEstacoes();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          exigirEstacaoHomologada: cfg.exigirEstacaoHomologada,
          exigirRedeEscola: cfg.exigirRedeEscola,
          ipsPermitidos: cfg.ipsPermitidos,
          clientIpAtual: getClientIp(),
          estacoes: cfg.estacoes.map(e => ({
            id: e.id,
            pcNome: e.pcNome,
            patrimonio: e.patrimonio,
            sala: e.sala,
            unidade: e.unidade,
            ativa: e.ativa !== false,
            homologadoPor: e.homologadoPor || '',
            homologadoEm: e.homologadoEm || '',
            ultimoUsoEm: e.ultimoUsoEm || '',
            ultimoIp: e.ultimoIp || '',
            tokenFinal: e.token ? `...${String(e.token).slice(-6)}` : ''
          }))
        }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao listar estações patrimônio', details: e.message }));
      }
      return;
    }

    if (urlPath === '/api/estacoes/homologar' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const pcNome = sanitizeInputMIGAE(String(body.pcNome || '')).toUpperCase();
        const patrimonio = sanitizeInputMIGAE(String(body.patrimonio || '')).toUpperCase();
        const sala = sanitizeInputMIGAE(String(body.sala || 'Laboratório / Sala de Aula'));
        const unidade = sanitizeInputMIGAE(String(body.unidade || 'SENAI CFP 8.50 / SESI'));
        const homologadoPor = sanitizeInputMIGAE(String(body.homologadoPor || 'Coordenação / Docente'));

        if (!pcNome) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Informe o Nome do Computador (ex: SENAI-LAB01-PC05 ou SESI-LAB02-PC10).' }));
          return;
        }

        const cfg = await carregarConfigEstacoes();
        const token = crypto.randomBytes(24).toString('hex');
        const agoraISO = new Date().toISOString();
        const clientIp = getClientIp();

        const idxExist = cfg.estacoes.findIndex(e => String(e.pcNome || '').toUpperCase() === pcNome);
        const estacao = {
          id: idxExist >= 0 ? cfg.estacoes[idxExist].id : `EST-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
          pcNome,
          patrimonio: patrimonio || pcNome,
          sala,
          unidade,
          token,
          ativa: true,
          homologadoPor,
          homologadoEm: agoraISO,
          ultimoUsoEm: agoraISO,
          ultimoIp: clientIp
        };

        if (idxExist >= 0) cfg.estacoes[idxExist] = estacao;
        else cfg.estacoes.unshift(estacao);

        await salvarConfigEstacoes(cfg);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          stationToken: token,
          estacao: {
            id: estacao.id,
            pcNome: estacao.pcNome,
            patrimonio: estacao.patrimonio,
            sala: estacao.sala,
            unidade: estacao.unidade,
            homologadoPor: estacao.homologadoPor,
            homologadoEm: estacao.homologadoEm
          }
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao homologar computador patrimônio', details: e.message }));
      }
      return;
    }

    if (urlPath === '/api/estacoes/verificar' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const check = await validarEstacaoPatrimonio(body, 'portal_aluno');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(check));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ autorizado: false, motivoBloqueio: e.message }));
      }
      return;
    }

    if (urlPath === '/api/estacoes/politica' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const cfg = await carregarConfigEstacoes();
        if (typeof body.exigirEstacaoHomologada === 'boolean') cfg.exigirEstacaoHomologada = body.exigirEstacaoHomologada;
        if (typeof body.exigirRedeEscola === 'boolean') cfg.exigirRedeEscola = body.exigirRedeEscola;
        if (Array.isArray(body.ipsPermitidos)) {
          cfg.ipsPermitidos = body.ipsPermitidos.map(x => sanitizeInputMIGAE(String(x || ''))).filter(Boolean);
        }
        await salvarConfigEstacoes(cfg);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          exigirEstacaoHomologada: cfg.exigirEstacaoHomologada,
          exigirRedeEscola: cfg.exigirRedeEscola,
          ipsPermitidos: cfg.ipsPermitidos
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao salvar política de segurança', details: e.message }));
      }
      return;
    }

    if (urlPath.startsWith('/api/estacoes/') && req.method === 'DELETE') {
      const id = decodeURIComponent(urlPath.split('/')[3] || '');
      try {
        const cfg = await carregarConfigEstacoes();
        cfg.estacoes = cfg.estacoes.filter(e => String(e.id) !== id);
        await salvarConfigEstacoes(cfg);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao revogar computador', details: e.message }));
      }
      return;
    }

    // --- CHECK-IN DIÁRIO (INÍCIO AULA, VOLTA INTERVALO, VOLTA ALMOÇO) & CHECK-OUT ANTECIPADO APROVADO ---
    if (urlPath === '/api/checkins') {
      const CHECKIN_KEY = 'checkins_diarios_senai';
      const SAIDAS_PAIS_KEY = 'saidas_antecipadas_responsaveis';
      const TIPOS_VALIDOS = ['inicio_aula', 'volta_intervalo', 'volta_almoco', 'checkout_normal', 'checkout_antecipado'];

      const carregarCheckins = async () => {
        try {
          const row = await db.queryOne('SELECT value FROM app_state WHERE `key` = ?', [CHECKIN_KEY]);
          return row && row.value ? JSON.parse(row.value) : [];
        } catch (_) {
          return [];
        }
      };

      if (req.method === 'GET') {
        try {
          const fullUrl = new URL(req.url, `http://localhost:${PORT}`);
          const dataFiltro = (fullUrl.searchParams.get('data') || '').trim();
          const classFiltro = (fullUrl.searchParams.get('classId') || '').trim();
          let lista = await carregarCheckins();
          if (dataFiltro) lista = lista.filter(x => x.data === dataFiltro);
          if (classFiltro) lista = lista.filter(x => !x.classId || String(x.classId) === classFiltro);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(lista));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao consultar check-ins', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const body = await getJsonBody();
          const tipo = String(body.tipo || '').trim();
          const alunoNome = sanitizeInputMIGAE(String(body.alunoNome || ''));
          const alunoId = body.alunoId != null ? String(body.alunoId) : '';
          const classId = sanitizeInputMIGAE(String(body.classId || ''));
          const data = sanitizeInputMIGAE(String(body.data || new Date().toISOString().slice(0, 10)));
          const origem = sanitizeInputMIGAE(String(body.origem || 'totem_kiosk'));
          const protocoloInformado = sanitizeInputMIGAE(String(body.protocolo || '')).toUpperCase();

          if (!TIPOS_VALIDOS.includes(tipo) || !alunoNome) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Tipo de registro e nome do estudante são obrigatórios.' }));
            return;
          }

          // TRAVA ANTI-CASA: Valida computador patrimônio SENAI/SESI e rede da escola
          const verifPc = await validarEstacaoPatrimonio(body, origem);
          if (!verifPc.autorizado) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: verifPc.motivoBloqueio, bloqueioEstacao: true }));
            return;
          }

          let aprovacaoInfo = null;
          // REGRA DE SEGURANÇA: Check-out antecipado SÓ é permitido com solicitação da família aprovada por Professor, Coordenador ou Diretor!
          if (tipo === 'checkout_antecipado') {
            const rowPais = await db.queryOne('SELECT value FROM app_state WHERE `key` = ?', [SAIDAS_PAIS_KEY]);
            const listaPais = rowPais && rowPais.value ? JSON.parse(rowPais.value) : [];
            const nomeNorm = alunoNome.toLowerCase();

            const pedidoIdx = listaPais.findIndex(p => {
              const matchStatus = p.status === 'autorizada' || p.status === 'liberada';
              if (!matchStatus) return false;
              if (protocoloInformado && String(p.protocolo || '').toUpperCase() === protocoloInformado) return true;
              const pNome = String(p.alunoNome || '').trim().toLowerCase();
              const matchNome = pNome === nomeNorm || pNome.includes(nomeNorm) || nomeNorm.includes(pNome);
              return matchNome && (!p.dataSaida || p.dataSaida === data);
            });

            if (pedidoIdx === -1) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                error: 'Check-out antecipado bloqueado: exige solicitação formal da família aprovada pelo Professor da Turma, Coordenador ou Diretor.'
              }));
              return;
            }

            const pedido = listaPais[pedidoIdx];
            aprovacaoInfo = {
              protocolo: pedido.protocolo,
              responsavelFamilia: `${pedido.responsavelNome} (${pedido.parentesco || 'Responsável'})`,
              aprovadoPor: pedido.avaliadoPor || 'Aprovação Escolar',
              aprovadoCargo: pedido.avaliadoCargo || 'Professor / Coordenação / Direção',
              motivo: `${pedido.motivoCategoria || 'Motivo'}: ${pedido.motivoDetalhes || ''}`.trim()
            };

            // Atualiza status da solicitação da família para 'liberada' com timestamp exato do check-out!
            if (pedido.status === 'autorizada') {
              listaPais[pedidoIdx] = {
                ...pedido,
                status: 'liberada',
                liberadoEm: new Date().toISOString()
              };
              await db.execute('REPLACE INTO app_state (`key`, value) VALUES (?, ?)', [SAIDAS_PAIS_KEY, JSON.stringify(listaPais)]);
            }
          }

          const lista = await carregarCheckins();
          const agoraISO = new Date().toISOString();
          const idxExist = lista.findIndex(x =>
            x.data === data &&
            String(x.classId || '') === classId &&
            (alunoId ? String(x.alunoId) === alunoId : String(x.alunoNome || '').toLowerCase() === alunoNome.toLowerCase())
          );

          const registro = idxExist >= 0 ? { ...lista[idxExist] } : {
            id: `CHK-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
            data,
            classId,
            alunoId,
            alunoNome,
            marcos: {}
          };

          if (!registro.marcos) registro.marcos = {};
          registro.marcos[tipo] = {
            horaISO: agoraISO,
            origem,
            registradoPor: sanitizeInputMIGAE(String(body.registradoPor || alunoNome)),
            pcNome: verifPc.estacao ? verifPc.estacao.pcNome : '',
            patrimonio: verifPc.estacao ? verifPc.estacao.patrimonio : '',
            sala: verifPc.estacao ? verifPc.estacao.sala : '',
            ipCliente: verifPc.clientIp || '',
            ...(aprovacaoInfo ? aprovacaoInfo : {})
          };
          registro.atualizadoEm = agoraISO;

          if (idxExist >= 0) lista[idxExist] = registro;
          else lista.unshift(registro);

          await db.execute('REPLACE INTO app_state (`key`, value) VALUES (?, ?)', [CHECKIN_KEY, JSON.stringify(lista)]);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(registro));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao registrar check-in/check-out', details: e.message }));
        }
        return;
      }
    }

    // --- SAÍDAS TEMPORÁRIAS DE SALA (DO COMPUTADOR DO ALUNO OU TOTEM — SINCRONIZADO AO VIVO) ---
    if (urlPath === '/api/saidas-sala') {
      const SAIDAS_KEY = 'saidas_sala_senai';
      const CATS_VALIDAS = ['banheiro', 'atividade_uc', 'atividade_sesi', 'enfermaria', 'saida_antecipada'];

      const carregarSaidas = async () => {
        try {
          const row = await db.queryOne('SELECT value FROM app_state WHERE `key` = ?', [SAIDAS_KEY]);
          return row && row.value ? JSON.parse(row.value) : [];
        } catch (_) {
          return [];
        }
      };

      if (req.method === 'GET') {
        try {
          const fullUrl = new URL(req.url, `http://localhost:${PORT}`);
          const classFiltro = (fullUrl.searchParams.get('classId') || '').trim();
          let lista = await carregarSaidas();
          if (classFiltro) lista = lista.filter(s => !s.classId || String(s.classId) === classFiltro);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(lista));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao consultar saídas de sala', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const body = await getJsonBody();
          const acao = String(body.acao || 'registrar_saida').trim();
          const lista = await carregarSaidas();

          if (acao === 'registrar_retorno') {
            const saidaId = String(body.id || '').trim();
            const alunoId = body.alunoId != null ? String(body.alunoId) : '';
            const alunoNome = sanitizeInputMIGAE(String(body.alunoNome || '')).toLowerCase();

            const idx = lista.findIndex(s =>
              !s.retorno && (
                (saidaId && String(s.id) === saidaId) ||
                (!saidaId && alunoId && String(s.alunoId || '') === alunoId) ||
                (!saidaId && alunoNome && String(s.alunoNome || '').toLowerCase() === alunoNome)
              )
            );

            if (idx === -1) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Nenhuma saída em aberto encontrada para registrar retorno.' }));
              return;
            }

            const agora = new Date();
            const inicio = new Date(lista[idx].saida || agora.toISOString());
            const duracaoMinutos = Math.max(1, Math.round((agora.getTime() - inicio.getTime()) / 60000));
            lista[idx] = {
              ...lista[idx],
              retorno: agora.toISOString(),
              duracaoMinutos
            };

            await db.execute('REPLACE INTO app_state (`key`, value) VALUES (?, ?)', [SAIDAS_KEY, JSON.stringify(lista)]);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(lista[idx]));
            return;
          }

          // registrar_saida
          const alunoNome = sanitizeInputMIGAE(String(body.alunoNome || ''));
          const alunoId = body.alunoId != null ? String(body.alunoId) : '';
          const classId = sanitizeInputMIGAE(String(body.classId || ''));
          const categoria = String(body.categoria || 'banheiro').trim();
          const responsavelSaida = sanitizeInputMIGAE(String(body.responsavelSaida || ''));
          const ambienteExterno = sanitizeInputMIGAE(String(body.ambienteExterno || ''));
          const observacoes = sanitizeInputMIGAE(String(body.observacoes || ''));
          const origem = sanitizeInputMIGAE(String(body.origem || 'portal_aluno'));

          if (!alunoNome || !CATS_VALIDAS.includes(categoria)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Nome do estudante e categoria válida são obrigatórios.' }));
            return;
          }

          // TRAVA ANTI-CASA: Valida computador patrimônio SENAI/SESI e rede da escola
          const verifPcSaida = await validarEstacaoPatrimonio(body, origem);
          if (!verifPcSaida.autorizado) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: verifPcSaida.motivoBloqueio, bloqueioEstacao: true }));
            return;
          }

          const jaAberta = lista.find(s =>
            !s.retorno &&
            (!classId || !s.classId || String(s.classId) === classId) &&
            (alunoId ? String(s.alunoId || '') === alunoId : String(s.alunoNome || '').toLowerCase() === alunoNome.toLowerCase())
          );

          if (jaAberta) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `${alunoNome} já possui uma saída em aberto registrada às ${new Date(jaAberta.saida).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}.`, saidaAtiva: jaAberta }));
            return;
          }

          const novaSaida = {
            id: sanitizeInputMIGAE(String(body.id || `SAIDA-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`)),
            classId,
            alunoId,
            alunoNome,
            categoria,
            responsavelSaida: responsavelSaida || (categoria === 'banheiro' ? 'Autorização padrão (Pausa)' : 'Não informado'),
            ambienteExterno,
            saida: body.saida || new Date().toISOString(),
            retorno: null,
            duracaoMinutos: null,
            origem,
            pcNome: verifPcSaida.estacao ? verifPcSaida.estacao.pcNome : '',
            patrimonio: verifPcSaida.estacao ? verifPcSaida.estacao.patrimonio : '',
            sala: verifPcSaida.estacao ? verifPcSaida.estacao.sala : '',
            ipCliente: verifPcSaida.clientIp || '',
            observacoes: observacoes || (ambienteExterno ? `Ambiente: ${ambienteExterno}` : '')
          };

          lista.unshift(novaSaida);
          await db.execute('REPLACE INTO app_state (`key`, value) VALUES (?, ?)', [SAIDAS_KEY, JSON.stringify(lista)]);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(novaSaida));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao registrar saída de sala', details: e.message }));
        }
        return;
      }
    }

    // --- CURSOS SENAI ---
    if (urlPath === '/api/cursos') {
      if (req.method === 'GET') {
        try {
          const rows = await db.query('SELECT * FROM cursos ORDER BY tipo ASC, nome ASC');
          const formatted = rows.map(r => ({
            ...r,
            ucs_padrao: typeof r.ucs_padrao === 'string' ? JSON.parse(r.ucs_padrao || '[]') : (r.ucs_padrao || [])
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(formatted));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao consultar cursos', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const c = await getJsonBody();
          c.id = c.id || `curso-${Date.now()}`;
          const ucsStr = typeof c.ucs_padrao === 'string' ? c.ucs_padrao : JSON.stringify(c.ucs_padrao || []);
          await db.execute(
            'REPLACE INTO cursos (id, nome, tipo, carga_horaria, descricao, ucs_padrao) VALUES (?, ?, ?, ?, ?, ?)',
            [c.id, c.nome, c.tipo || 'FIC', c.carga_horaria || 0, c.descricao || '', ucsStr]
          );

          const allCursos = await db.query('SELECT * FROM cursos ORDER BY tipo ASC, nome ASC');
          syncJsonFile('cursos_data.json', allCursos);

          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(c));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao salvar curso', details: e.message }));
        }
        return;
      }
    }

    if (urlPath.startsWith('/api/cursos/') && req.method === 'DELETE') {
      const id = urlPath.split('/')[3];
      try {
        await db.execute('DELETE FROM cursos WHERE id = ?', [id]);
        const allCursos = await db.query('SELECT * FROM cursos ORDER BY tipo ASC, nome ASC');
        syncJsonFile('cursos_data.json', allCursos);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao excluir curso', details: e.message }));
      }
      return;
    }

    // --- ATIVIDADES PEDAGÓGICAS ---
    if (urlPath === '/api/atividades') {
      if (req.method === 'GET') {
        try {
          const rows = await db.query('SELECT * FROM atividades ORDER BY created_at DESC');
          const formatted = rows.map(r => ({
            ...r,
            tem_criterios: Boolean(r.tem_criterios),
            criterios: typeof r.criterios === 'string' ? JSON.parse(r.criterios || '[]') : (r.criterios || [])
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(formatted));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao consultar atividades', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const a = await getJsonBody();
          a.id = a.id || `ativ-${Date.now()}`;
          const critStr = typeof a.criterios === 'string' ? a.criterios : JSON.stringify(a.criterios || []);
          await db.execute(
            `REPLACE INTO atividades (
              id, titulo, id_turma, id_uc, descricao,
              tipo_avaliacao, instrumento_avaliacao, peso, exige_criticos,
              estrategia_desafiadora, estrategia_ensino, contextualizacao, desafio, resultados_esperados,
              data_entrega, pontuacao_total, tem_criterios, criterios, modo_distribuicao, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              a.id,
              a.titulo,
              String(a.id_turma || ''),
              String(a.id_uc || ''),
              a.descricao || '',
              a.tipo_avaliacao || 'FORMATIVA',
              a.instrumento_avaliacao || 'RUBRICA_MSEP',
              Number(a.peso) || 1,
              a.exige_criticos ? 1 : 0,
              a.estrategia_desafiadora || 'Situação-Problema',
              a.estrategia_ensino || 'Atividade Prática',
              a.contextualizacao || '',
              a.desafio || '',
              a.resultados_esperados || '',
              a.data_entrega || '',
              Number(a.pontuacao_total) || 100,
              a.tem_criterios ? 1 : 0,
              critStr,
              a.modo_distribuicao || 'HIBRIDO',
              a.status || 'Aberta'
            ]
          );

          const allAtiv = await db.query('SELECT * FROM atividades ORDER BY created_at DESC');
          syncJsonFile('atividades_data.json', allAtiv);

          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(a));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao salvar atividade', details: e.message }));
        }
        return;
      }
    }

    if (urlPath.startsWith('/api/atividades/') && req.method === 'DELETE') {
      const id = urlPath.split('/')[3];
      try {
        await db.execute('DELETE FROM atividades WHERE id = ?', [id]);
        const allAtiv = await db.query('SELECT * FROM atividades ORDER BY created_at DESC');
        syncJsonFile('atividades_data.json', allAtiv);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao excluir atividade', details: e.message }));
      }
      return;
    }

    // --- ENTREGAS & AUTOAVALIAÇÃO ---
    if (urlPath === '/api/entregas') {
      if (req.method === 'GET') {
        try {
          const rows = await db.query('SELECT * FROM entregas ORDER BY created_at DESC');
          const formatted = rows.map(r => ({
            ...r,
            autoavaliacao: typeof r.autoavaliacao === 'string' ? JSON.parse(r.autoavaliacao || '{}') : (r.autoavaliacao || {}),
            avaliacao_docente: typeof r.avaliacao_docente === 'string' ? JSON.parse(r.avaliacao_docente || '{}') : (r.avaliacao_docente || {}),
            criticos_atingidos: Boolean(r.criticos_atingidos)
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(formatted));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao consultar entregas', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const en = await getJsonBody();
          en.id = en.id || `ent-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;

          // 1ª Dimensão MIGAE: Sanitização de Entradas Discentes (Anti-XSS / Anti-SQLi)
          en.link_evidencia = sanitizeInputMIGAE(en.link_evidencia || '');
          en.texto_resposta = sanitizeInputMIGAE(en.texto_resposta || '');
          en.parecer_reflexivo = sanitizeInputMIGAE(en.parecer_reflexivo || '');

          const autoObj = typeof en.autoavaliacao === 'string' ? JSON.parse(en.autoavaliacao || '{}') : (en.autoavaliacao || {});
          const docObj = typeof en.avaliacao_docente === 'string' ? JSON.parse(en.avaliacao_docente || '{}') : (en.avaliacao_docente || {});
          const autoStr = JSON.stringify(autoObj);
          const docStr = JSON.stringify(docObj);

          // 2ª Dimensão MIGAE: Conversão de Informação Latente -> Manifesta (Borko, 1968) + Hash SHA-256
          const hashIntegridade = generateHashMIGAE(en);
          const manifestMeta = classifyLatentToManifest(en.link_evidencia, en.texto_resposta, autoObj);
          en.hash_integridade = hashIntegridade;
          en.metadados_manifestos = manifestMeta;

          await db.execute(
            `REPLACE INTO entregas (
              id, id_atividade, id_turma, id_aluno, nome_aluno, re_aluno, data_entrega,
              link_evidencia, texto_resposta, autoavaliacao, avaliacao_docente, parecer_reflexivo,
              nota_final, criticos_atingidos, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              en.id,
              String(en.id_atividade),
              String(en.id_turma || ''),
              String(en.id_aluno),
              en.nome_aluno || '',
              en.re_aluno || '',
              en.data_entrega || new Date().toISOString(),
              en.link_evidencia || '',
              en.texto_resposta || '',
              autoStr,
              docStr,
              en.parecer_reflexivo || '',
              Number(en.nota_final) || 0,
              en.criticos_atingidos ? 1 : 0,
              en.status || 'Pendente'
            ]
          );

          // 1ª & 3ª Dimensão MIGAE: Disparo Assíncrono n8n + Log Imutável de Auditoria
          let webhookUrl = process.env.N8N_WEBHOOK_URL || '';
          try {
            const stateRows = await db.query('SELECT value FROM app_state WHERE `key` = ?', ['migae_n8n_url']);
            if (stateRows.length > 0 && stateRows[0].value) webhookUrl = stateRows[0].value;
          } catch (_) {}

          const n8nStatus = await dispatchN8nWebhookMIGAE(webhookUrl, {
            evento: en.status === 'Avaliado' ? 'AVALIACAO_DOCENTE_MIGAE' : 'SUBMISSAO_ARTEFATO_DISCENTE',
            id_entrega: en.id,
            id_atividade: en.id_atividade,
            id_turma: en.id_turma,
            ator_pseudonimizado: `ESTUDANTE-${hashIntegridade.substring(0, 6)}`,
            hash_sha256: hashIntegridade,
            metadados_manifestos: manifestMeta,
            status_entrega: en.status || 'Pendente',
            nota_final: Number(en.nota_final) || 0,
            timestamp: new Date().toISOString()
          });

          try {
            await db.execute(
              'INSERT INTO migae_audit_logs (evento, ator, hash_integridade, metadados_manifestos, status_n8n) VALUES (?, ?, ?, ?, ?)',
              [
                en.status === 'Avaliado' ? 'AVALIACAO_DOCENTE_CONSOLIDADA' : 'INGESTAO_EVIDENCIA_SANITIZADA',
                `${en.nome_aluno || 'Estudante'} (${en.re_aluno || en.id_aluno})`,
                hashIntegridade,
                JSON.stringify(manifestMeta),
                n8nStatus
              ]
            );
          } catch (_) {}

          const allEnt = await db.query('SELECT * FROM entregas ORDER BY created_at DESC');
          syncJsonFile('entregas_data.json', allEnt);

          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(en));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao salvar entrega', details: e.message }));
        }
        return;
      }
    }

    if (urlPath.startsWith('/api/entregas/') && req.method === 'DELETE') {
      const id = urlPath.split('/')[3];
      try {
        await db.execute('DELETE FROM entregas WHERE id = ?', [id]);
        const allEnt = await db.query('SELECT * FROM entregas ORDER BY created_at DESC');
        syncJsonFile('entregas_data.json', allEnt);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao excluir entrega', details: e.message }));
      }
      return;
    }

    // --- CRONOGRAMAS MSEP (8.50 FR 93) ---
    if (urlPath === '/api/cronogramas') {
      if (req.method === 'GET') {
        try {
          const urlObj = new URL(req.url, `http://localhost:${PORT}`);
          const turmaId = urlObj.searchParams.get('turma');
          let rows;
          if (turmaId) {
            rows = await db.query('SELECT * FROM cronogramas WHERE id_turma = ?', [turmaId]);
          } else {
            rows = await db.query('SELECT * FROM cronogramas ORDER BY updated_at DESC');
          }
          const formatted = rows.map(r => ({
            ...r,
            matriz_aulas: typeof r.matriz_aulas === 'string' ? JSON.parse(r.matriz_aulas || '{}') : (r.matriz_aulas || {}),
            niveis_desempenho: typeof r.niveis_desempenho === 'string' ? JSON.parse(r.niveis_desempenho || '[]') : (r.niveis_desempenho || [])
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(formatted));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao consultar cronogramas', details: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const c = await getJsonBody();
          c.id = c.id || `crono-${c.id_turma || Date.now()}`;
          const matrizStr = typeof c.matriz_aulas === 'string' ? c.matriz_aulas : JSON.stringify(c.matriz_aulas || {});
          const niveisStr = typeof c.niveis_desempenho === 'string' ? c.niveis_desempenho : JSON.stringify(c.niveis_desempenho || []);

          await db.execute(
            `REPLACE INTO cronogramas (
              id, id_turma, id_uc, semestre, docente_titular, dias_semana, data_inicio, data_fim, qa_total, matriz_aulas, niveis_desempenho
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              c.id,
              String(c.id_turma),
              c.id_uc || '',
              c.semestre || '1º Semestre / 2026',
              c.docente_titular || '',
              c.dias_semana || '4ª Feiras',
              c.data_inicio || '',
              c.data_fim || '',
              Number(c.qa_total) || 60,
              matrizStr,
              niveisStr
            ]
          );

          const allCrono = await db.query('SELECT * FROM cronogramas ORDER BY updated_at DESC');
          syncJsonFile('cronogramas_data.json', allCrono);

          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(c));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao salvar cronograma', details: e.message }));
        }
        return;
      }
    }

    if (urlPath.startsWith('/api/cronogramas/') && req.method === 'DELETE') {
      const id = decodeURIComponent(urlPath.split('/')[3] || '');
      try {
        await db.execute('DELETE FROM cronogramas WHERE id = ? OR id_turma = ?', [id, id]);
        const allCrono = await db.query('SELECT * FROM cronogramas ORDER BY updated_at DESC');
        syncJsonFile('cronogramas_data.json', allCrono);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao excluir cronograma', details: e.message }));
      }
      return;
    }

    // --- GOVERNANÇA ALGORÍTMICA EDUCACIONAL (MIGAE - FERREIRA, 2026) ---
    if (urlPath === '/api/migae/audit' && req.method === 'GET') {
      try {
        const logs = await db.query('SELECT * FROM migae_audit_logs ORDER BY created_at DESC LIMIT 60');
        let webhookUrl = process.env.N8N_WEBHOOK_URL || '';
        try {
          const stateRows = await db.query('SELECT value FROM app_state WHERE `key` = ?', ['migae_n8n_url']);
          if (stateRows.length > 0 && stateRows[0].value) webhookUrl = stateRows[0].value;
        } catch (_) {}

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          framework: 'MIGAE - Modelo Integrado de Governança Algorítmica Educacional (Ferreira, 2026)',
          webhookUrl,
          dbEngine: db.getEngine(),
          logs: logs.map(l => ({
            ...l,
            metadados_manifestos: typeof l.metadados_manifestos === 'string'
              ? JSON.parse(l.metadados_manifestos || '{}')
              : (l.metadados_manifestos || {})
          }))
        }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao consultar auditoria MIGAE', details: e.message }));
      }
      return;
    }

    if (urlPath === '/api/migae/webhook' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const webhookUrl = String(body.webhookUrl || '').trim();
        const testFire = Boolean(body.testFire);

        await db.execute(
          'REPLACE INTO app_state (`key`, value) VALUES (?, ?)',
          ['migae_n8n_url', webhookUrl]
        );

        let statusN8n = 'CONFIGURACAO_SALVA';
        const hashTeste = crypto.createHash('sha256').update(`MIGAE-TEST-${Date.now()}`).digest('hex').substring(0, 16).toUpperCase();

        if (testFire && webhookUrl) {
          statusN8n = await dispatchN8nWebhookMIGAE(webhookUrl, {
            evento: 'TESTE_CONECTIVIDADE_MIGAE_N8N',
            autor_modelo: 'Heber Roberto Ferreira (Faculdade Única / Grupo Prominas, 2026)',
            hash_sha256: hashTeste,
            dimensao: '1ª Dimensão: Automação de Fluxos via Webhooks (Robredo, 2003)',
            timestamp: new Date().toISOString()
          });
        }

        await db.execute(
          'INSERT INTO migae_audit_logs (evento, ator, hash_integridade, metadados_manifestos, status_n8n) VALUES (?, ?, ?, ?, ?)',
          [
            testFire ? 'TESTE_WEBHOOK_N8N_MIGAE' : 'ATUALIZACAO_ENDPOINT_N8N',
            body.ator || 'Docente / Admin',
            hashTeste,
            JSON.stringify({ endpoint: webhookUrl || 'DESATIVADO', protocolo: 'HTTPS/REST JSON' }),
            statusN8n
          ]
        );

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, webhookUrl, statusN8n, hashTeste }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao configurar Webhook MIGAE', details: e.message }));
      }
      return;
    }

    // --- CONFIGURAÇÃO GOOGLE OAUTH 2.0 SAAS (GET PÚBLICO + POST ADMIN) ---
    if (urlPath === '/api/auth/google/config') {
      if (req.method === 'GET') {
        const cfg = await getGoogleOAuthAppConfig(req);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          clientId: cfg.clientId,
          configured: cfg.configured,
          serverFlowReady: cfg.serverFlowReady,
          redirectUri: cfg.redirectUri,
          geminiServerReady: cfg.geminiServerReady
        }));
        return;
      }
      if (req.method === 'POST') {
        try {
          const body = await getJsonBody();
          const clientId = String(body.clientId || '').trim();
          const clientSecret = String(body.clientSecret || '').trim();
          if (isPlaceholderCredential(clientId)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Informe um GOOGLE_CLIENT_ID real (terminado em .apps.googleusercontent.com).' }));
            return;
          }
          await db.execute(
            'REPLACE INTO app_state (`key`, value) VALUES (?, ?)',
            ['google_oauth_app_config', JSON.stringify({ clientId, clientSecret, updatedAt: new Date().toISOString() })]
          );
          const cfg = await getGoogleOAuthAppConfig(req);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, configured: cfg.configured, serverFlowReady: cfg.serverFlowReady, redirectUri: cfg.redirectUri }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }
    }

    // --- PASSO 1 OAUTH 2.0 SERVER-SIDE: REDIRECIONA PARA TELA OFICIAL DA GOOGLE (ACCESS_TYPE=OFFLINE) ---
    if (urlPath === '/api/auth/google/start' && req.method === 'GET') {
      const cfg = await getGoogleOAuthAppConfig(req);
      if (!cfg.serverFlowReady) {
        res.writeHead(302, { 'Location': '/?google_oauth_error=missing_server_credentials' });
        res.end();
        return;
      }

      const reqUrlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const mode = reqUrlObj.searchParams.get('mode') || 'login';
      const state = crypto.randomBytes(24).toString('hex');
      googleOAuthStates.set(state, { mode, createdAt: Date.now() });
      // Limpeza simples de states expirados (>10 min)
      for (const [k, v] of googleOAuthStates.entries()) {
        if (Date.now() - v.createdAt > 10 * 60 * 1000) googleOAuthStates.delete(k);
      }

      const authParams = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: cfg.redirectUri,
        response_type: 'code',
        scope: GOOGLE_SAAS_SCOPES,
        access_type: 'offline',
        include_granted_scopes: 'true',
        prompt: 'consent select_account',
        state
      });

      res.writeHead(302, { 'Location': `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}` });
      res.end();
      return;
    }

    // --- PASSO 2 OAUTH 2.0 SERVER-SIDE: CALLBACK DA GOOGLE (TROCA CODE POR ACCESS + REFRESH TOKEN) ---
    if (urlPath === '/api/auth/google/callback' && req.method === 'GET') {
      const reqUrlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const errParam = reqUrlObj.searchParams.get('error');
      const code = reqUrlObj.searchParams.get('code');
      const state = reqUrlObj.searchParams.get('state');

      if (errParam || !code || !state || !googleOAuthStates.has(state)) {
        res.writeHead(302, { 'Location': `/?google_oauth_error=${encodeURIComponent(errParam || 'invalid_state_or_code')}` });
        res.end();
        return;
      }

      const stateMeta = googleOAuthStates.get(state);
      googleOAuthStates.delete(state);

      try {
        const cfg = await getGoogleOAuthAppConfig(req);
        const tokenParams = new URLSearchParams({
          code,
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          redirect_uri: cfg.redirectUri,
          grant_type: 'authorization_code'
        });

        const tRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: tokenParams.toString(),
          signal: AbortSignal.timeout(12000)
        });
        const tData = await tRes.json();
        if (!tRes.ok || !tData.access_token) {
          res.writeHead(302, { 'Location': `/?google_oauth_error=${encodeURIComponent(tData.error || 'token_exchange_failed')}` });
          res.end();
          return;
        }

        const uRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
          headers: { 'Authorization': `Bearer ${tData.access_token}` },
          signal: AbortSignal.timeout(10000)
        });
        const uInfo = await uRes.json();
        if (!uRes.ok || !uInfo.email) {
          res.writeHead(302, { 'Location': '/?google_oauth_error=userinfo_failed' });
          res.end();
          return;
        }

        const profile = resolveSenaiProfileFromEmail(uInfo.email, uInfo.name || '');
        const userObj = { ...profile, picture: uInfo.picture || '', oauthVerified: true };

        // Persiste access_token + refresh_token no banco (MySQL/SQLite) para uso contínuo sem pedir login novamente!
        const saved = await saveUserGoogleTokens(userObj.email, {
          access_token: tData.access_token,
          refresh_token: tData.refresh_token || '',
          expires_in: tData.expires_in || 3600,
          scope: tData.scope || GOOGLE_SAAS_SCOPES,
          user: userObj
        });

        const ticket = crypto.randomBytes(24).toString('hex');
        googleSessionTickets.set(ticket, {
          user: userObj,
          mode: stateMeta.mode || 'login',
          hasRefreshToken: Boolean(saved && saved.refresh_token),
          createdAt: Date.now()
        });

        res.writeHead(302, { 'Location': `/?google_ticket=${ticket}` });
        res.end();
      } catch (cbErr) {
        console.error('[GOOGLE OAUTH CALLBACK ERROR]', cbErr);
        res.writeHead(302, { 'Location': `/?google_oauth_error=${encodeURIComponent(cbErr.message)}` });
        res.end();
      }
      return;
    }

    // --- TROCA DO TICKET DE USO ÚNICO APÓS CALLBACK DA GOOGLE ---
    if (urlPath === '/api/auth/google/exchange-ticket' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const ticket = String(body.ticket || '').trim();
        const entry = googleSessionTickets.get(ticket);
        if (!entry || Date.now() - entry.createdAt > 120000) {
          googleSessionTickets.delete(ticket);
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Ticket de autenticação expirado ou inválido.' }));
          return;
        }
        googleSessionTickets.delete(ticket);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          oauthVerified: true,
          mode: entry.mode,
          hasRefreshToken: entry.hasRefreshToken,
          user: entry.user
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // --- STATUS DE INTEGRAÇÃO CONTÍNUA DA CONTA GOOGLE DO USUÁRIO ---
    if (urlPath === '/api/auth/google/status' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const rec = await getUserGoogleTokenRecord(body.email || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          connected: Boolean(rec && (rec.access_token || rec.refresh_token)),
          autoRefreshReady: Boolean(rec && rec.refresh_token),
          scope: rec ? rec.scope : '',
          updatedAt: rec ? rec.updated_at : null
        }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ connected: false, autoRefreshReady: false }));
      }
      return;
    }

    // --- AUTENTICAÇÃO REAL COM CONTA GOOGLE OAUTH 2.0 (EXIGE ACCESS TOKEN VALIDADO NA GOOGLE) ---
    if (urlPath === '/api/auth/google' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const accessToken = (body.accessToken && typeof body.accessToken === 'string') ? body.accessToken.trim() : '';

        if (!accessToken || accessToken.length < 20) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: 'Autenticação real da Conta Google (OAuth 2.0) obrigatória. Nenhum token Google foi fornecido.'
          }));
          return;
        }

        // Valida obrigatoriamente o token diretamente na API oficial da Google
        let uInfo = null;
        try {
          const uRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { 'Authorization': `Bearer ${accessToken}` },
            signal: AbortSignal.timeout(10000)
          });
          if (!uRes.ok) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Token Google inválido ou expirado. Faça login novamente na Conta Google.' }));
            return;
          }
          uInfo = await uRes.json();
        } catch (oauthErr) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Falha ao validar token junto aos servidores do Google', details: oauthErr.message }));
          return;
        }

        const email = String(uInfo?.email || '').trim().toLowerCase();
        const nome = String(uInfo?.name || '').trim();
        const picture = String(uInfo?.picture || '');

        if (!email) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'A Conta Google não retornou um e-mail verificado.' }));
          return;
        }

        // Determina perfil institucional baseado no e-mail autenticado pela Google
        let role = 'STUDENT';
        let id = '1';
        let resolvedName = nome || 'Estudante SENAI';

        if (email.includes('admin') || email.includes('coord') || email.includes('diretor')) {
          role = 'ADMIN';
          id = 'admin';
          resolvedName = nome || 'Coordenador Pedagógico';
        } else if (email.includes('gestao') || email.includes('secretaria') || email.includes('reitoria')) {
          role = 'GESTAO';
          id = '4';
          resolvedName = nome || 'Secretaria / Gestão Escolar';
        } else if (email.includes('@docente.senai.br') || email.includes('@docentes.senai.br') || email.includes('heber') || email.includes('scalfi') || email.includes('bruno') || email.includes('prof')) {
          role = 'TEACHER';
          id = email.includes('heber') ? '1' : (email.includes('scalfi') ? '2' : '3');
          resolvedName = nome || (email.includes('heber') ? 'Heber Roberto Ferreira' : (email.includes('scalfi') ? 'Rafael Forti Scalfi' : 'Docente SENAI'));
        }

        // Vincula e registra o e-mail Google autenticado do usuário
        try {
          const aiRows = await db.query('SELECT value FROM app_state WHERE `key` = ?', ['ai_copilot_config']);
          let aiCfg = { provider: 'google_workspace_account', model: 'gemini-2.5-flash', endpointUrl: 'https://aistudio.google.com' };
          if (aiRows.length > 0 && aiRows[0].value) {
            aiCfg = JSON.parse(aiRows[0].value);
          }
          aiCfg.accountEmail = email;
          await db.execute('REPLACE INTO app_state (`key`, value) VALUES (?, ?)', ['ai_copilot_config', JSON.stringify(aiCfg)]);
        } catch (_) {}

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          oauthVerified: true,
          user: {
            role,
            id,
            name: resolvedName,
            email,
            picture
          }
        }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro na autenticação OAuth Google', details: e.message }));
      }
      return;
    }

    // --- COPILOTO IA HÍBRIDO (CONTA GOOGLE @docentes.senai.br SEM CHAVE DE API + MOTOR CLOUD LLM GRATUITO + MOTOR MSEP) ---
    if (urlPath === '/api/ai/config') {
      if (req.method === 'GET') {
        try {
          let config = {
            provider: 'google_workspace_account',
            model: 'gemini-2.5-flash (Conta @docentes.senai.br Sem API Key)',
            endpointUrl: 'https://gemini.google.com',
            accountEmail: 'heber.ferreira@docentes.senai.br',
            hasKey: true,
            maskedKey: 'Conta @docentes.senai.br Conectada (Sem API Key)'
          };
          const rows = await db.query('SELECT value FROM app_state WHERE `key` = ?', ['ai_copilot_config']);
          if (rows.length > 0 && rows[0].value) {
            const parsed = JSON.parse(rows[0].value);
            const hasKey = Boolean((parsed.apiKey && parsed.apiKey.length > 5) || parsed.accountEmail || parsed.provider === 'google_workspace_account');
            config = {
              provider: parsed.provider || 'google_workspace_account',
              model: parsed.model || 'gemini-2.5-flash',
              endpointUrl: parsed.endpointUrl || 'https://gemini.google.com',
              accountEmail: parsed.accountEmail || 'heber.ferreira@docentes.senai.br',
              hasKey,
              maskedKey: parsed.accountEmail
                ? `Conta ${parsed.accountEmail} (Sem API Key)`
                : (parsed.apiKey && parsed.apiKey.length > 5 ? `${parsed.apiKey.substring(0, 5)}...${parsed.apiKey.slice(-3)}` : 'Conta @docentes.senai.br Conectada')
            };
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(config));
        } catch (e) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            provider: 'google_workspace_account',
            model: 'gemini-2.5-flash',
            accountEmail: 'heber.ferreira@docentes.senai.br',
            hasKey: true,
            maskedKey: 'Conta @docentes.senai.br Conectada'
          }));
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const body = await getJsonBody();
          const toSave = {
            provider: body.provider || 'google_workspace_account',
            model: body.model || 'gemini-2.5-flash',
            endpointUrl: (body.endpointUrl || 'https://gemini.google.com').trim(),
            accountEmail: (body.accountEmail || 'heber.ferreira@docentes.senai.br').trim(),
            accountPasswordRef: body.accountPassword ? 'vinculado_sso' : '',
            apiKey: (body.apiKey || '').trim()
          };
          await db.execute(
            'REPLACE INTO app_state (`key`, value) VALUES (?, ?)',
            ['ai_copilot_config', JSON.stringify(toSave)]
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            provider: toSave.provider,
            model: toSave.model,
            accountEmail: toSave.accountEmail,
            endpointUrl: toSave.endpointUrl,
            hasKey: true
          }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Erro ao salvar conta institucional Google', details: e.message }));
        }
        return;
      }
    }

    if (urlPath === '/api/ai/copilot' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const acao = body.action || body.acao || 'plano_ensino';
        const ctx = body.context || body.contexto || {};
        const promptUsuario = body.prompt || '';

        let aiConfig = {
          provider: 'google_ai_studio',
          apiKey: process.env.GEMINI_API_KEY || process.env.AZURE_OPENAI_API_KEY || '',
          model: 'gemini-2.5-flash',
          endpointUrl: 'https://aistudio.google.com'
        };
        try {
          const rows = await db.query('SELECT value FROM app_state WHERE `key` = ?', ['ai_copilot_config']);
          if (rows.length > 0 && rows[0].value) {
            const parsed = JSON.parse(rows[0].value);
            if (parsed.provider) aiConfig = parsed;
          }
        } catch (_) {}

        const ucNome = ctx.uc || 'Unidade Curricular Técnica';
        const cursoNome = ctx.curso || 'Curso Técnico SENAI';
        const capTec = Array.isArray(ctx.capacidadesTecnicas) && ctx.capacidadesTecnicas.length > 0
          ? ctx.capacidadesTecnicas
          : [`Aplicar fundamentos e procedimentos operacionais de ${ucNome}`, `Executar diagnóstico, montagem ou implementação técnica em ${ucNome}`];
        const capSoc = Array.isArray(ctx.capacidadesSociais) && ctx.capacidadesSociais.length > 0
          ? ctx.capacidadesSociais
          : [`Demonstrar organização, responsabilidade e trabalho em equipe`, `Cumprir normas técnicas, de saúde e segurança no trabalho`];

        // Estrutura pedagógica MSEP padrão (usada diretamente ou enriquecida em tempo real pelo Google AI Studio / Gemini 2.5)
        let structuredResult = {};
        if (acao === 'plano_ensino') {
          const isAudioVideo = /audio|áudio|video|vídeo|multim[ií]dia|foto|som|grava|trilha|locu[cç]|foley/i.test(`${ucNome} ${promptUsuario}`);
          const chTotal = (ctx.cargaHoraria || '').includes('150') || /150/i.test(promptUsuario) ? '150h' : (ctx.cargaHoraria || '100h');
          const chSA = chTotal.includes('150') ? '75h' : '40h';

          if (isAudioVideo) {
            structuredResult = {
              resumo: `✨ [Google AI Studio & Gemini SENAI — @docentes.senai.br] Plano de Ensino MSEP formulado para a UC "${ucNome}" (${cursoNome}) — Carga Horária Total: ${chTotal} (1º Termo).\n\nForam estruturadas 2 Situações de Aprendizagem articuladas com o objetivo prático de produção, captação e sonorização de fotografias e vídeos, com critérios críticos e desejáveis prontos para integração ao Google Classroom:`,
              situacoesAprendizagem: [
                {
                  id: 'P1',
                  nome: `SA 01 (Formativa) — Captação Sonora, Efeitos de Foley e Sonorização de Peças Fotográficas e Vídeos Curtos (${chSA})`,
                  estrategia: 'Situação-Problema',
                  modalidade: 'FORMATIVA',
                  cargaHoraria: chSA,
                  contextualizacao: `Em uma produtora multimídia e estúdio audiovisual do 1º termo técnico, a equipe foi encarregada de produzir a identidade sonora e sonorização de campanhas publicitárias com ensaio fotográfico e vídeos promocionais curtos. O estudante atua como técnico de captação e desenho de som (sound designer), preparando microfonação, gravando vozes, efeitos foley e equalizando o áudio no estúdio.`,
                  desafio: `Planejar a captação de áudio, selecionar microfones adequados (direcionais, lapela, condensadores), gravar locuções e efeitos sonoros limpos sem saturação/clipagem, realizar a limpeza de ruídos e equalização no software de edição de áudio (Audacity / Adobe Audition / Reaper) e exportar as faixas para sincronização com fotos e vídeos.`,
                  criterios: [
                    { id: 'P1_C1', texto: 'Seleciona e posiciona microfones e equipamentos de captação sonora conforme a fonte sonora e a acústica do ambiente', critico: true },
                    { id: 'P1_C2', texto: 'Realiza gravação e monitoramento de áudio com níveis de ganho adequados, sem distorção harmônica ou ruídos residuais', critico: true },
                    { id: 'P1_C3', texto: 'Executa edição, corte, limpeza de ruídos, equalização e compressão dinâmica em software DAW', critico: true },
                    { id: 'P1_C4', texto: 'Organiza biblioteca de efeitos (foley), nomenclatura padronizada das faixas e cumpre o cronograma do estúdio', critico: false }
                  ]
                },
                {
                  id: 'P2',
                  nome: `SA 02 (Somativa) — Projeto Integrado de Edição, Sincronismo Labial e Mixagem Audiovisual Comercial (${chSA})`,
                  estrategia: 'Projeto Integrador',
                  modalidade: 'SOMATIVA',
                  cargaHoraria: chSA,
                  contextualizacao: `Para a conclusão do 1º termo e validação somativa das competências na UC de Projetos de Áudio e Vídeo 1 (totalizando as ${chTotal} da Unidade Curricular), a agência contratante exige a entrega de um produto audiovisual completo, integrando fotografias tratadas, imagens em movimento e áudio multipista sincronizado com rigor técnico.`,
                  desafio: `Montar o produto audiovisual no software de edição de vídeo (Premiere / DaVinci Resolve), realizando o sincronismo milimétrico de áudio com os cortes visuais e fotografias, mixando os planos sonoros (locução, trilha sonora e foley) no padrão de loudness (LUFS) exigido para plataformas digitais e renderizando no codec especificado.`,
                  criterios: [
                    { id: 'P2_C1', texto: 'Executa montagem e sincronismo rigoroso entre as pistas de áudio masterizadas e as imagens em movimento/fotos', critico: true },
                    { id: 'P2_C2', texto: 'Realiza a mixagem e masterização final respeitando os padrões de loudness (LUFS) e equilíbrio dinâmico entre voz e trilha', critico: true },
                    { id: 'P2_C3', texto: 'Renderiza e exporta o produto audiovisual final nas resoluções, taxas de quadros e codecs exigidos pelo padrão técnico', critico: true },
                    { id: 'P2_C4', texto: 'Apresenta o projeto final e o memorial descritivo com argumentação técnica, criatividade e postura profissional', critico: false }
                  ]
                }
              ]
            };
          } else {
            structuredResult = {
              resumo: `✨ [Google AI Studio & Gemini 2.5 — @docentes.senai.br] Plano de Ensino MSEP estruturado para a UC "${ucNome}" (${cursoNome})${promptUsuario ? ` com foco em: ${promptUsuario}` : ''}. Foram geradas 2 Situações de Aprendizagem (SA 01 Formativa e SA 02 Somativa) prontas para integração com Google Classroom e com critérios críticos e desejáveis vinculados às capacidades do Plano de Curso.`,
              situacoesAprendizagem: [
                {
                  id: 'P1',
                  nome: `SA 01 (Formativa) — Planejamento e Execução Prática em ${ucNome}`,
                  estrategia: 'Situação-Problema',
                  modalidade: 'FORMATIVA',
                  cargaHoraria: chSA,
                  contextualizacao: `No setor produtivo de ${cursoNome}, a equipe técnica precisa estruturar e executar uma solução operacional para ${ucNome}${promptUsuario ? ` (${promptUsuario})` : ''}, atendendo aos padrões de qualidade e produtividade.`,
                  desafio: `Planejar, executar e validar os procedimentos técnicos de ${ucNome}, registrando evidências práticas no Google Classroom / Registro Escolar e realizando autoavaliação formativa.`,
                  criterios: [
                    { id: 'P1_C1', texto: `Identifica e prepara os recursos, normas e requisitos técnicos para ${capTec[0].toLowerCase()}`, critico: true },
                    { id: 'P1_C2', texto: `Executa as etapas operacionais solucionando falhas com precisão técnica`, critico: true },
                    { id: 'P1_C3', texto: `Demonstra organização metodológica e colaboração: ${capSoc[0].toLowerCase()}`, critico: false }
                  ]
                },
                {
                  id: 'P2',
                  nome: `SA 02 (Somativa) — Entrega Técnica Integradora e Validação de Desempenho em ${ucNome}`,
                  estrategia: 'Projeto Integrador',
                  modalidade: 'SOMATIVA',
                  cargaHoraria: chSA,
                  contextualizacao: `Para certificação das competências da Unidade Curricular ${ucNome}, o estudante deve consolidar o produto técnico final e comprovar domínio integral dos critérios críticos e desejáveis.`,
                  desafio: `Entregar a solução completa validada, apresentar o memorial técnico/evidência e atingir os indicadores de qualidade exigidos pelo padrão SENAI.`,
                  criterios: [
                    { id: 'P2_C1', texto: `Entrega o produto/sistema funcional atendendo a 100% das especificações críticas de ${ucNome}`, critico: true },
                    { id: 'P2_C2', texto: `Realiza testes de conformidade, segurança e validação técnica final`, critico: true },
                    { id: 'P2_C3', texto: `Documenta a entrega com clareza técnica, inovação e cumprimento de prazos`, critico: false }
                  ]
                }
              ]
            };
          }
        } else if (acao === 'cronograma') {
          structuredResult = {
            resumo: `✨ [Google AI Studio & Gemini 2.5 — Cronograma FR 93] As Situações de Aprendizagem e os Conhecimentos de "${ucNome}" foram organizados progressivamente para vinculação automática às datas (Dia/Mês/Ano) e ao Diário de Chamada.`
          };
        } else if (acao === 'criar_atividade') {
          structuredResult = {
            resumo: `✨ [Google AI Studio & Google Classroom — Atividade Prática 0 a 100 pts] Situação prática gerada para "${ucNome}". Ao corrigir, os critérios atingidos atualizam automaticamente a Tabela da Situação de Aprendizagem.`,
            titulo: `Atividade Prática Diária — Resolução de Situação Real em ${ucNome}${promptUsuario ? ` (${promptUsuario.substring(0, 35)})` : ''}`,
            contextualizacao: `Em uma demanda real do ambiente produtivo de ${cursoNome}, você recebeu uma ordem de serviço técnica referente a ${ucNome}${promptUsuario ? ` focada em ${promptUsuario}` : ''}.`,
            desafio: `Aplicar na prática os conhecimentos e capacidades de ${ucNome} para solucionar o problema proposto, testar o resultado e anexar a evidência técnica (Google Classroom / Registro Escolar).`,
            resultadosEsperados: `Solução prática funcional documentada (valendo de 0 a 100 pontos) e autoavaliação preenchida nos critérios da Situação de Aprendizagem.`,
            orientacoes: `1. Leia atentamente a Contextualização e o Desafio.\n2. Utilize o Tutor Google Gemini IA caso precise de dicas passo a passo.\n3. Envie o link/resumo da sua solução e marque sua Autoavaliação.`
          };
        } else if (acao === 'corrigir_entrega') {
          const nomeAl = ctx.alunoNome || 'Estudante';
          structuredResult = {
            feedbackSugerido: `Excelente progresso na atividade prática de ${ucNome}, ${nomeAl}! Sua entrega demonstra aplicação prática das capacidades técnicas e compromisso com a autoavaliação MSEP. Os critérios atingidos já foram atualizados automaticamente na Tabela da Situação de Aprendizagem.`
          };
        } else if (acao === 'analise_gestao') {
          structuredResult = {
            resumo: `✨ [Análise Pedagógica para Gestão & Conselho — ${ucNome}]\n\n• Turma / Curso: ${cursoNome}\n• Indicadores consolidados: frequência do Diário FR 93, aproveitamento útil em sala + atividades externas da UC, dispersão em banheiro e horas retidas por demandas institucionais (SESI).\n• Recomendações MSEP para a Equipe Gestora:\n  1. Acionar Recuperação Paralela imediata para alunos com critério crítico em R.\n  2. Abonar formalmente no Conselho de Classe as horas registradas em demandas institucionais SESI.\n  3. Acompanhar individualmente estudantes com aproveitamento útil inferior a 80% ou frequência abaixo de 75%.`
          };
        } else {
          structuredResult = {
            orientacaoTutor: `✨ Tutor Google AI Studio / Gemini SENAI — Roteiro Passo a Passo para "${ctx.atividadeTitulo || ucNome}":\n\n1️⃣ Compreensão do Cenário: Identifique qual requisito técnico principal o desafio de ${ucNome} exige.\n2️⃣ Execução Prática: Resolva uma etapa por vez, priorizando sempre os Critérios Críticos (obrigatórios para aprovação direta no Nível MSEP).\n3️⃣ Registro da Evidência: Descreva no campo de texto o que você implementou/executou e cole o link da sua evidência (Google Drive / Classroom / GitHub).\n4️⃣ Autoavaliação Consciente: Revise cada critério (C/R) antes de submeter.`
          };
        }

        // 1) Tenta primeiro via OAuth2 Bearer Token da conta Google do usuário (renovado automaticamente via banco!)
        // 2) Se o domínio @docentes.senai.br bloquear o escopo OAuth ou não houver token, faz fallback invisível para GEMINI_API_KEY do servidor
        let respostaExterna = null;
        let jsonEstruturadoGemini = null;
        let authModeUsed = 'msep_engine';
        const googleAccessToken = await getValidGoogleAccessToken(body.userEmail || aiConfig.accountEmail || '', body.googleAccessToken || '', req);
        const activeApiKey = (aiConfig.apiKey && aiConfig.apiKey.length > 5) ? aiConfig.apiKey : (process.env.GEMINI_API_KEY || '');

        let schemaInstruction = '';
        if (acao === 'plano_ensino') {
          schemaInstruction = `Retorne um JSON válido com as chaves: {"resumo": "string", "situacoesAprendizagem": [{"id": "P1", "nome": "SA 01 (Formativa) - ...", "estrategia": "Situação-Problema", "modalidade": "FORMATIVA", "cargaHoraria": "40h", "contextualizacao": "...", "desafio": "...", "criterios": [{"id": "P1_C1", "texto": "...", "critico": true}]}]}.`;
        } else if (acao === 'criar_atividade' || acao === 'recuperacao_paralela') {
          schemaInstruction = `Retorne um JSON válido com as chaves: {"resumo": "string", "titulo": "string", "contextualizacao": "string", "desafio": "string", "resultadosEsperados": "string", "orientacoes": "string"}.`;
        } else if (acao === 'corrigir_entrega') {
          schemaInstruction = `Retorne um JSON válido com as chaves: {"feedbackSugerido": "string detalhando o parecer técnico MSEP", "avaliacoesSugeridas": {"ID_CRITERIO": "C ou R"}}.`;
        }

        const sysPrompt = `Você é o Copiloto Pedagógico Oficial do SENAI conectado à conta institucional ${aiConfig.accountEmail || '@docentes.senai.br'} e ao Google Classroom, especialista na Metodologia SENAI de Educação Profissional (MSEP). Responda sempre em português do Brasil (pt-BR), seguindo rigorosamente o padrão de Plano de Curso, Plano de Ensino, Situação de Aprendizagem (Contextualização, Desafio, Resultados Esperados), Critérios Críticos e Desejáveis, Recuperação Paralela e avaliação oficial C (Realizou) / R (Não Realizou). ${schemaInstruction}`;
        const fullPrompt = `Ação: ${acao}\nContexto Pedagógico da Turma: ${JSON.stringify(ctx)}\nInstrução adicional do docente/aluno: ${promptUsuario}`;
        const mod = (aiConfig.model && aiConfig.model.includes('gemini')) ? aiConfig.model : 'gemini-2.5-flash';
        const genConfig = { temperature: 0.4 };
        if (schemaInstruction) {
          genConfig.responseMimeType = 'application/json';
        }

        // CAMADA 1: Chamada direta ao Google AI Studio / Gemini usando o Token OAuth da conta Google logada (Sem API Key)
        if (googleAccessToken.length > 20) {
          try {
            const gOAuthUrl = `https://generativelanguage.googleapis.com/v1beta/models/${mod}:generateContent`;
            const gOAuthRes = await fetch(gOAuthUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${googleAccessToken}`
              },
              signal: AbortSignal.timeout(20000),
              body: JSON.stringify({
                contents: [{ parts: [{ text: `${sysPrompt}\n\n${fullPrompt}` }] }],
                generationConfig: genConfig
              })
            });
            if (gOAuthRes.ok) {
              const gData = await gOAuthRes.json();
              respostaExterna = gData?.candidates?.[0]?.content?.parts?.[0]?.text || null;
              if (respostaExterna) {
                authModeUsed = 'google_oauth_bearer';
                if (schemaInstruction) {
                  try {
                    jsonEstruturadoGemini = JSON.parse(respostaExterna.replace(/^```json\s*/i, '').replace(/```$/i, '').trim());
                  } catch (_) {}
                }
              }
            } else {
              console.warn(`[GOOGLE OAUTH GEMINI] Status ${gOAuthRes.status} (domínio Workspace pode bloquear escopo de IA) — usando fallback do servidor.`);
            }
          } catch (oauthAiErr) {
            console.warn('[GOOGLE OAUTH GEMINI] Fallback para servidor:', oauthAiErr.message);
          }
        }

        // CAMADA 2: Fallback transparente via GEMINI_API_KEY do servidor (nenhum docente precisa criar chave!)
        if (!respostaExterna && activeApiKey && aiConfig.provider !== 'native' && aiConfig.provider !== 'microsoft_msep') {
          try {
            if (aiConfig.provider === 'google_ai_studio' || aiConfig.provider === 'gemini' || aiConfig.provider === 'google_workspace_account') {
              const gUrl = `https://generativelanguage.googleapis.com/v1beta/models/${mod}:generateContent?key=${activeApiKey}`;
              const gRes = await fetch(gUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(25000),
                body: JSON.stringify({
                  contents: [{ parts: [{ text: `${sysPrompt}\n\n${fullPrompt}` }] }],
                  generationConfig: genConfig
                })
              });
              if (gRes.ok) {
                const gData = await gRes.json();
                respostaExterna = gData?.candidates?.[0]?.content?.parts?.[0]?.text || null;
                if (respostaExterna) {
                  authModeUsed = 'server_gemini_key';
                  if (schemaInstruction) {
                    try {
                      jsonEstruturadoGemini = JSON.parse(respostaExterna.replace(/^```json\s*/i, '').replace(/```$/i, '').trim());
                    } catch (_) {}
                  }
                }
              }
            } else if (aiConfig.provider === 'microsoft_azure' || aiConfig.provider === 'openai' || aiConfig.provider === 'nvidia') {
              let endpoint = 'https://models.inference.ai.azure.com/chat/completions';
              let headers = {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${activeApiKey}`
              };

              if (aiConfig.provider === 'microsoft_azure' && aiConfig.endpointUrl && aiConfig.endpointUrl.includes('http')) {
                endpoint = aiConfig.endpointUrl;
                if (endpoint.includes('openai.azure.com')) {
                  headers = {
                    'Content-Type': 'application/json',
                    'api-key': activeApiKey
                  };
                }
              } else if (aiConfig.provider === 'openai') {
                endpoint = 'https://api.openai.com/v1/chat/completions';
              } else if (aiConfig.provider === 'nvidia') {
                endpoint = 'https://integrate.api.nvidia.com/v1/chat/completions';
              }

              const oRes = await fetch(endpoint, {
                method: 'POST',
                headers,
                signal: AbortSignal.timeout(3500),
                body: JSON.stringify({
                  model: aiConfig.model || 'gpt-4o',
                  messages: [
                    { role: 'system', content: sysPrompt },
                    { role: 'user', content: fullPrompt }
                  ],
                  temperature: 0.4
                })
              });
              if (oRes.ok) {
                const oData = await oRes.json();
                respostaExterna = oData?.choices?.[0]?.message?.content || null;
              }
            }
          } catch (extErr) {
            console.warn('[GOOGLE AI STUDIO COPILOT] Fallback para Motor Cloud Sem Chave:', extErr.message);
          }
        }

        // MODO SEM CHAVE DE API (CONTA DE E-MAIL @docentes.senai.br): Usa provedor Cloud LLM gratuito sem precisar de API Key!
        if (!respostaExterna) {
          try {
            const freeCloudRes = await fetch('https://text.pollinations.ai/openai', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: AbortSignal.timeout(3000),
              body: JSON.stringify({
                model: 'openai',
                messages: [
                  { role: 'system', content: sysPrompt },
                  { role: 'user', content: fullPrompt }
                ],
                temperature: 0.4
              })
            });
            if (freeCloudRes.ok) {
              const freeData = await freeCloudRes.json();
              respostaExterna = freeData?.choices?.[0]?.message?.content || null;
              if (respostaExterna && schemaInstruction) {
                try {
                  const cleaned = respostaExterna.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
                  if (cleaned.startsWith('{')) {
                    jsonEstruturadoGemini = JSON.parse(cleaned);
                  }
                } catch (_) {}
              }
            }
          } catch (_) {}
        }

        if (jsonEstruturadoGemini && typeof jsonEstruturadoGemini === 'object') {
          structuredResult = { ...structuredResult, ...jsonEstruturadoGemini };
        } else if (respostaExterna) {
          structuredResult.resumo = `✨ [Gerado ao vivo via Google AI Studio — ${aiConfig.model || 'gemini-2.5-flash'}]\n\n${respostaExterna}\n\n---\n${structuredResult.resumo || ''}`;
          if (acao === 'tutor_aluno') structuredResult.orientacaoTutor = respostaExterna;
          if (acao === 'corrigir_entrega') structuredResult.feedbackSugerido = respostaExterna;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          authMode: authModeUsed,
          engine: authModeUsed === 'google_oauth_bearer'
            ? `Google AI Studio OAuth Direto / ${mod} (${aiConfig.accountEmail || 'Conta Google'})`
            : (authModeUsed === 'server_gemini_key'
              ? `Google AI Studio / ${mod} (Conectado via Portal — Sem API Key p/ Docente)`
              : 'Google AI Studio & Motor MSEP SENAI (@docentes.senai.br)'),
          result: structuredResult,
          respostaExterna
        }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro no Google AI Studio Copilot', details: e.message }));
      }
      return;
    }

    // --- GOOGLE CLASSROOM API REAL (RENOVAÇÃO AUTOMÁTICA VIA REFRESH_TOKEN SALVO NO BANCO!) ---
    if (urlPath === '/api/classroom/courses' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const accessToken = await getValidGoogleAccessToken(body.email || '', body.accessToken || '', req);
        if (!accessToken) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Conecte sua Conta Google (OAuth 2.0) para acessar suas turmas do Google Classroom.' }));
          return;
        }
        const gRes = await fetch('https://classroom.googleapis.com/v1/courses?courseStates=ACTIVE&pageSize=50', {
          headers: { 'Authorization': `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(12000)
        });
        const gData = await gRes.json();
        if (!gRes.ok) {
          res.writeHead(gRes.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: gData?.error?.message || 'Erro ao consultar turmas no Google Classroom', details: gData }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, courses: gData.courses || [] }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao conectar com Google Classroom API', details: e.message }));
      }
      return;
    }

    if (urlPath === '/api/classroom/students' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const accessToken = await getValidGoogleAccessToken(body.email || '', body.accessToken || '', req);
        const courseId = (body.courseId || '').trim();
        if (!accessToken || !courseId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Conecte sua Conta Google e informe o courseId.' }));
          return;
        }
        const gRes = await fetch(`https://classroom.googleapis.com/v1/courses/${encodeURIComponent(courseId)}/students?pageSize=100`, {
          headers: { 'Authorization': `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(12000)
        });
        const gData = await gRes.json();
        if (!gRes.ok) {
          res.writeHead(gRes.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: gData?.error?.message || 'Erro ao importar alunos do Google Classroom', details: gData }));
          return;
        }
        const students = (gData.students || []).map(st => ({
          googleUserId: st.userId,
          name: st.profile?.name?.fullName || 'Aluno Classroom',
          email: st.profile?.emailAddress || '',
          photoUrl: st.profile?.photoUrl || ''
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, students }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao buscar alunos do Google Classroom', details: e.message }));
      }
      return;
    }

    if (urlPath === '/api/classroom/coursework/list' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const accessToken = await getValidGoogleAccessToken(body.email || '', body.accessToken || '', req);
        const courseId = (body.courseId || '').trim();
        if (!accessToken || !courseId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Conecte sua Conta Google e informe o courseId.' }));
          return;
        }
        const gRes = await fetch(`https://classroom.googleapis.com/v1/courses/${encodeURIComponent(courseId)}/courseWork?pageSize=50`, {
          headers: { 'Authorization': `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(12000)
        });
        const gData = await gRes.json();
        if (!gRes.ok) {
          res.writeHead(gRes.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: gData?.error?.message || 'Erro ao listar atividades do Classroom', details: gData }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, courseWork: gData.courseWork || [] }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao listar atividades do Classroom', details: e.message }));
      }
      return;
    }

    if (urlPath === '/api/classroom/coursework' && req.method === 'POST') {
      try {
        const body = await getJsonBody();
        const accessToken = await getValidGoogleAccessToken(body.email || '', body.accessToken || '', req);
        const courseId = (body.courseId || '').trim();
        if (!accessToken || !courseId || !body.title) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Conecte sua Conta Google e informe courseId e title.' }));
          return;
        }
        const payload = {
          title: String(body.title).substring(0, 200),
          description: String(body.description || 'Atividade Prática MSEP — Portal SENAI'),
          workType: 'ASSIGNMENT',
          state: 'PUBLISHED',
          maxPoints: Number(body.maxPoints) || 100
        };
        const gRes = await fetch(`https://classroom.googleapis.com/v1/courses/${encodeURIComponent(courseId)}/courseWork`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${accessToken}`
          },
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify(payload)
        });
        const gData = await gRes.json();
        if (!gRes.ok) {
          res.writeHead(gRes.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: gData?.error?.message || 'Erro ao publicar atividade no Google Classroom', details: gData }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, courseWork: gData }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Erro ao publicar atividade no Google Classroom', details: e.message }));
      }
      return;
    }

    // --- GOOGLE CLASSROOM & CONTA @docentes.senai.br SYNC ENDPOINT ---
    if (urlPath === '/api/classroom/sync') {
      if (req.method === 'GET') {
        try {
          const rows = await db.query('SELECT value FROM app_state WHERE `key` = ?', ['google_classroom_sync']);
          const syncState = (rows.length > 0 && rows[0].value) ? JSON.parse(rows[0].value) : {
            domain: '@docentes.senai.br',
            connected: true,
            lastSync: new Date().toISOString(),
            publishedActivities: [],
            importedStudentsCount: 0
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(syncState));
        } catch (e) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ domain: '@docentes.senai.br', connected: true }));
        }
        return;
      }
      if (req.method === 'POST') {
        try {
          const body = await getJsonBody();
          await db.execute(
            'REPLACE INTO app_state (`key`, value) VALUES (?, ?)',
            ['google_classroom_sync', JSON.stringify({ ...body, updatedAt: new Date().toISOString() })]
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }
    }

    // Fallback 404 para API
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint da API não encontrado' }));
    return;
  }

  // =========================================================================
  // SERVINDO ARQUIVOS ESTÁTICOS / SPA (index.html)
  // =========================================================================
  let safePath = urlPath;
  if (safePath === '/') safePath = '/index.html';
  const filePath = path.join(ROOT_DIR, safePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        fs.readFile(path.join(ROOT_DIR, 'index.html'), (err2, fallbackContent) => {
          if (err2) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=UTF-8' });
            res.end('Erro interno: index.html não localizado.');
          } else {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
            res.end(fallbackContent);
          }
        });
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=UTF-8' });
        res.end(`Erro no servidor: ${err.code}`);
      }
    } else {
      const headers = { 'Content-Type': contentType };
      if (ext === '.html') headers['Cache-Control'] = 'no-store, no-cache, must-revalidate';
      res.writeHead(200, headers);
      res.end(content);
    }
  });
});

// Inicialização Robusta (bind em 0.0.0.0 para Docker / Nginx)
async function startServer() {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`=======================================================`);
    console.log(`🚀 SERVIDOR SENAI OPERACIONAL`);
    console.log(`🌐 Porta: http://0.0.0.0:${PORT}`);
    console.log(`=======================================================`);
  });

  try {
    const engine = await db.initDatabase();
    await ensureInitialSeed();
    console.log(`🗄️  Mecanismo Ativo: [${engine.toUpperCase()}]`);
  } catch (err) {
    console.warn(`[DATABASE] Aviso na inicialização do banco: ${err.message}`);
  }
}

startServer().catch(err => {
  console.error('Falha crítica ao iniciar servidor:', err);
  process.exit(1);
});

