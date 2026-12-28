require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('./pool');

async function initDB() {
  const pool = db;
  try {
    const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    await pool.query(sql);
    console.log('Schema initialisé !');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS announcements (
        id SERIAL PRIMARY KEY,
        message TEXT NOT NULL,
        level VARCHAR(10) DEFAULT 'info',
        author_name TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    console.log('Table announcements OK');

    await pool.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL
      );
    `);
    console.log('Table app_settings OK');

    // ========== MIGRATIONS AUTO ==========
    console.log('🔄 Vérification des migrations...');

    // Ajouter colonne agent_display_order si elle n'existe pas
    await db.query(`
      ALTER TABLE agents 
      ADD COLUMN IF NOT EXISTS agent_display_order INTEGER DEFAULT 999;
    `);
    console.log('✅ Colonne agent_display_order OK');

    // Initialiser l'ordre pour les agents existants
    const { rows: agentsToOrder } = await db.query(
      'SELECT id FROM agents WHERE agent_display_order = 999 ORDER BY created_at ASC, id ASC'
    );
    for (let i = 0; i < agentsToOrder.length; i++) {
      await db.query('UPDATE agents SET agent_display_order = $1 WHERE id = $2', [i + 1, agentsToOrder[i].id]);
    }
    console.log('✅ Ordre des agents initialisé');
    // ========== FIN MIGRATIONS ==========

  } catch (err) {
    console.log('Schema:', err.message);
  }
}
initDB();

const express = require('express');
const cors = require('cors');
const authRouter = require('./auth');
const leavesRouter = require('./leaves');
const agentsRouter = require('./agents');
const { authenticate } = require('./auth-middleware');

const app = express();
const PORT = process.env.PORT || 3001;
console.log('API PlanniPro démarrée sur port ' + PORT);

app.use(cors({
  origin: function (origin, callback) {
    const allowed = [
      process.env.FRONTEND_URL,
      'http://localhost:5173',
      'https://plannipro-frontend.vercel.app',
    ];
    if (!origin || allowed.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('CORS non autorisé'));
    }
  },
  credentials: true,
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use('/api/auth', authRouter);
app.use('/api/leaves', leavesRouter);

// ========== ROUTE REORDER AGENTS (AVANT app.use('/api/agents')) ==========
app.patch('/api/agents/reorder', authenticate, async (req, res) => {
  try {
    if (req.agent.role !== 'manager' && req.agent.role !== 'admin') {
      return res.status(403).json({ error: 'Seuls les managers et admins peuvent réorganiser.' });
    }
    const { agentIds } = req.body;
    if (!agentIds || !Array.isArray(agentIds) || agentIds.length === 0) {
      return res.status(400).json({ error: 'agentIds invalide.' });
    }
    for (let i = 0; i < agentIds.length; i++) {
      await db.query('UPDATE agents SET agent_display_order = $1 WHERE id = $2', [i + 1, agentIds[i]]);
    }
    const { rows } = await db.query('SELECT * FROM agents ORDER BY agent_display_order');
    console.log('✅ Ordre réorganisé');
    res.json({ success: true, agents: rows });
  } catch (err) {
    console.error('❌ Erreur reorder:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});
// ========== FIN REORDER ==========

// ========== SEUL UN ADMIN PEUT MODIFIER, SUPPRIMER OU CRÉER UN AGENT ADMIN ==========
app.post('/api/agents', authenticate, (req, res, next) => {
  if (req.agent.role !== 'admin' && req.body && req.body.role === 'admin') {
    return res.status(403).json({ error: 'Seul un Admin peut créer un Admin.' });
  }
  next();
});

app.use('/api/agents/:id', authenticate, async (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || req.agent.role === 'admin') return next();
  if (req.body && req.body.role === 'admin') {
    return res.status(403).json({ error: 'Seul un Admin peut attribuer le profil Admin.' });
  }
  try {
    const { rows } = await db.query('SELECT role FROM agents WHERE id = $1', [req.params.id]);
    if (rows[0] && rows[0].role === 'admin') {
      return res.status(403).json({ error: 'Seul un Admin peut modifier un Admin.' });
    }
  } catch (_err) {
    // identifiant invalide : la route concernée décidera
  }
  next();
});
// ========== FIN PROTECTION ADMIN ==========

app.use('/api/agents', agentsRouter);
app.use('/api/teams', require('./routes/teams'));
app.use('/api/leave-types', require('./routes/leave-types'));
app.use('/api/astreintes', require('./astreintes'));
app.use('/api/announcement', require('./announcement'));

// ========== ORDRE D'AFFICHAGE DES ÉQUIPES (décidé par l'Admin, commun à tous les profils) ==========
app.get('/api/team-order', authenticate, async (_req, res) => {
  try {
    const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'team_order'");
    res.json({ order: rows[0]?.value || [] });
  } catch (err) {
    console.error('Erreur GET /api/team-order:', err.message);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

app.put('/api/team-order', authenticate, async (req, res) => {
  if (req.agent.role !== 'admin') {
    return res.status(403).json({ error: "Seul l'Admin peut définir l'ordre des équipes." });
  }
  const order = req.body && req.body.order;
  if (!Array.isArray(order) || order.length > 200 || !order.every(n => typeof n === 'string' && n.length <= 100)) {
    return res.status(400).json({ error: 'Ordre invalide.' });
  }
  try {
    await db.query(
      `INSERT INTO app_settings (key, value) VALUES ('team_order', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(order)]
    );
    res.json({ order });
  } catch (err) {
    console.error('Erreur PUT /api/team-order:', err.message);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});
// ========== FIN ORDRE DES ÉQUIPES ==========

// ========== REMPLACEMENTS AUTOMATIQUES (pour rétablir l'affectation initiale quand un congé est supprimé) ==========
app.get('/api/auto-swaps', authenticate, async (_req, res) => {
  try {
    const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'auto_swaps'");
    res.json({ swaps: rows[0]?.value || {} });
  } catch (err) {
    console.error('Erreur GET /api/auto-swaps:', err.message);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

app.put('/api/auto-swaps', authenticate, async (req, res) => {
  if (!['admin', 'manager', 'coordinator'].includes(req.agent.role)) {
    return res.status(403).json({ error: 'Accès refusé.' });
  }
  const swaps = req.body && req.body.swaps;
  if (!swaps || typeof swaps !== 'object' || Array.isArray(swaps) || Object.keys(swaps).length > 2000) {
    return res.status(400).json({ error: 'Données invalides.' });
  }
  try {
    await db.query(
      `INSERT INTO app_settings (key, value) VALUES ('auto_swaps', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(swaps)]
    );
    res.json({ swaps });
  } catch (err) {
    console.error('Erreur PUT /api/auto-swaps:', err.message);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});
// ========== FIN REMPLACEMENTS AUTOMATIQUES ==========

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.use((_req, res) => {
  res.status(404).json({ error: 'Route introuvable.' });
});

app.use((err, _req, res, _next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Erreur serveur interne.' });
});

app.listen(PORT, () => { });
