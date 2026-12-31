const express = require('express');
const db = require('./pool');
const { authenticate } = require('./auth-middleware');



const router = express.Router();
router.use(authenticate);

// Notification Teams : l'URL du webhook vient de la variable d'environnement TEAMS_WEBHOOK_URL.
// Une erreur d'envoi est seulement journalisée, elle ne bloque jamais la demande.
async function notifyTeams(title, text) {
  const url = process.env.TEAMS_WEBHOOK_URL;
  if (!url) return;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        type: 'message',
        attachments: [{
          contentType: 'application/vnd.microsoft.card.adaptive',
          content: {
            type: 'AdaptiveCard',
            version: '1.4',
            body: [
              { type: 'TextBlock', weight: 'Bolder', text: title },
              { type: 'TextBlock', wrap: true, text },
            ],
          },
        }],
      }),
    });
    if (!response.ok) console.error('Notification Teams refusée :', response.status);
  } catch (err) {
    console.error('Notification Teams impossible :', err.message);
  }
}

async function notifyDeletion(leave) {
  const { rows } = await db.query(`
    SELECT a.first_name, a.last_name, lt.code, lt.requires_approval,
           TO_CHAR(l.start_date, 'YYYY-MM-DD') AS start_day,
           TO_CHAR(l.end_date, 'YYYY-MM-DD') AS end_day
    FROM (SELECT $1::date AS start_date, $2::date AS end_date) l
    JOIN agents a ON a.id = $3
    JOIN leave_types lt ON lt.id = $4
  `, [leave.start_date, leave.end_date, leave.agent_id, leave.leave_type_id]);
  const info = rows[0];
  if (!info || !info.requires_approval || ['rueil', 'paris'].includes(String(info.code).toLowerCase())) return;
  const period = info.start_day === info.end_day
    ? `le ${frDate(info.start_day)}`
    : `du ${frDate(info.start_day)} au ${frDate(info.end_day)}`;
  const what = leave.status === 'pending' ? 'sa demande de congé' : 'son congé approuvé';
  await notifyTeams('Congé annulé', `${info.first_name} ${info.last_name} a supprimé ${what} ${period}.`);
}

// '2026-12-31' -> '31/12/2026'
const frDate = value => String(value).slice(0, 10).split('-').reverse().join('/');

// ── Un seul statut par jour et par agent : congé, Rueil ou Paris ──
const statusOf = code => ['rueil', 'paris'].includes(String(code).toLowerCase()) ? String(code).toLowerCase() : 'conge';
const isoDay = d => d.toISOString().slice(0, 10);
const shiftDay = (day, n) => { const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return isoDay(d); };
const hasWeekday = (start, end) => {
  for (let k = start; k <= end; k = shiftDay(k, 1)) {
    if (![0, 6].includes(new Date(k + 'T00:00:00Z').getUTCDay())) return true;
  }
  return false;
};

async function findConflicts(agentId, code, start, end) {
  const { rows } = await db.query(`
    SELECT l.id, l.leave_type_id, l.status, l.reason, l.comment, lt.code, lt.label,
           TO_CHAR(l.start_date, 'YYYY-MM-DD') AS start_day,
           TO_CHAR(l.end_date, 'YYYY-MM-DD') AS end_day
    FROM leaves l
    LEFT JOIN leave_types lt ON lt.id = l.leave_type_id
    WHERE l.agent_id = $1 AND l.status IN ('pending', 'approved')
      AND l.start_date <= $3 AND l.end_date >= $2
  `, [agentId, start, end]);
  return rows.filter(r => statusOf(r.code) !== statusOf(code)
    && hasWeekday(r.start_day > start ? r.start_day : start, r.end_day < end ? r.end_day : end));
}

// Retire la période [start, end] d'un enregistrement existant et conserve le reste
async function trimLeave(client, agentId, old, start, end) {
  const pieces = [[old.start_day, shiftDay(start, -1)], [shiftDay(end, 1), old.end_day]];
  for (const [from, to] of pieces) {
    if (from > to || !hasWeekday(from, to)) continue;
    await client.query(`
      INSERT INTO leaves (agent_id, leave_type_id, start_date, end_date, status, reason, comment)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [agentId, old.leave_type_id, from, to, old.status, old.reason, old.comment]);
  }
  await client.query('DELETE FROM leaves WHERE id = $1', [old.id]);
}

// GET /api/leaves
router.get('/', async (req, res) => {
  try {
    const { status, agent_id, month } = req.query;
    const params = [];
    const where = [];
    let i = 1;

    // Les agents ET managers/admins peuvent voir tous les congés
    // Optionnel : filtrer par agent_id si fourni (pour les managers/admins)
    if (agent_id) {
      where.push(`l.agent_id = $${i++}`);
      params.push(agent_id);
    }

    if (status) { where.push(`l.status = $${i++}`); params.push(status); }
    if (month) {
      where.push(`TO_CHAR(l.start_date, 'YYYY-MM') = $${i++}`);
      params.push(month);
    }

    const whereStr = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const { rows } = await db.query(`
      SELECT l.id, l.start_date, l.end_date, l.status, l.reason, l.comment, l.created_at,
             a.id AS agent_id, a.first_name, a.last_name, a.avatar_initials,
             t.name AS team_name,
             lt.code AS leave_type_code, lt.label AS leave_type_label, lt.color, lt.id AS leave_type_id
      FROM leaves l
      JOIN agents a ON a.id = l.agent_id
      LEFT JOIN teams t ON t.id = a.team_id
      LEFT JOIN leave_types lt ON lt.id = l.leave_type_id
      ${whereStr}
      ORDER BY l.created_at DESC
    `, params);

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /api/leaves
router.post('/', async (req, res) => {
  try {
    const { leave_type_code, start_date, end_date, reason, agent_id, replace_conflicts } = req.body;

    const target_agent_id = (req.agent.role !== 'agent' && agent_id) ? agent_id : req.agent.id;

    const ltResult = await db.query('SELECT * FROM leave_types WHERE code = $1', [leave_type_code]);
    if (!ltResult.rows.length) return res.status(400).json({ error: 'Type de congé invalide.' });
    const leaveType = ltResult.rows[0];

    const autoApprove = !leaveType.requires_approval || req.agent.role === 'manager' || req.agent.role === 'admin';
    const status = autoApprove ? 'approved' : 'pending';

    const conflicts = await findConflicts(target_agent_id, leaveType.code, start_date, end_date);
    if (conflicts.length && replace_conflicts !== true) {
      return res.status(409).json({
        code: 'STATUS_CONFLICT',
        error: 'Un autre statut existe déjà sur cette période.',
        new_label: leaveType.label,
        conflicts: conflicts.map(c => ({ label: c.label, start: c.start_day, end: c.end_day })),
      });
    }

    // Remplacement et nouvel enregistrement dans la même transaction, pour ne rien perdre en cas d'erreur
    const client = db.connect ? await db.connect() : db;
    let rows;
    try {
      if (db.connect) await client.query('BEGIN');
      for (const old of conflicts) await trimLeave(client, target_agent_id, old, start_date, end_date);
      ({ rows } = await client.query(`
        INSERT INTO leaves (agent_id, leave_type_id, start_date, end_date, status, reason)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *
      `, [target_agent_id, leaveType.id, start_date, end_date, status, reason || null]));
      if (db.connect) await client.query('COMMIT');
    } catch (err) {
      if (db.connect) await client.query('ROLLBACK');
      throw err;
    } finally {
      if (db.connect) client.release();
    }

    const leave = rows[0];

    const agentResult = await db.query(`
      SELECT a.first_name, a.last_name, a.avatar_initials, t.name AS team_name
      FROM agents a LEFT JOIN teams t ON t.id = a.team_id
      WHERE a.id = $1
    `, [target_agent_id]);

    const agent = agentResult.rows[0];

    // Seules les demandes à valider sont signalées (pas les présences sur site)
    if (status === 'pending' && !['rueil', 'paris'].includes(String(leaveType.code).toLowerCase())) {
      const period = frDate(start_date) === frDate(end_date)
        ? `le ${frDate(start_date)}`
        : `du ${frDate(start_date)} au ${frDate(end_date)}`;
      // Sans "await" : la réponse au site n'attend pas Teams
      notifyTeams(
        'Nouvelle demande à valider',
        `${agent.first_name} ${agent.last_name} : demande de congé ${period}.`
      );
    }

    res.status(201).json({
      leave: {
        ...leave,
        agent_id: target_agent_id,
        first_name: agent.first_name,
        last_name: agent.last_name,
        avatar_initials: agent.avatar_initials,
        team_name: agent.team_name,
        leave_type_code: leaveType.code,
        leave_type_label: leaveType.label,
        color: leaveType.color,
        leave_type_id: leaveType.id,
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// PATCH /api/leaves/:id
router.patch('/:id', async (req, res) => {
  // Seuls les managers et les administrateurs peuvent valider ou refuser
  if (req.agent.role !== 'manager' && req.agent.role !== 'admin') {
    return res.status(403).json({ error: 'Non autorisé.' });
  }
  try {
    const { status, comment } = req.body;
    const { rows } = await db.query(`
      UPDATE leaves SET status = $1, comment = $2 WHERE id = $3 RETURNING *
    `, [status, comment || null, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Congé introuvable.' });
    res.json({ leave: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// DELETE /api/leaves/:id
router.delete('/:id', async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM leaves WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Congé introuvable.' });

    const leave = rows[0];
    const canDelete = req.agent.role !== 'agent' || leave.agent_id === req.agent.id;
    if (!canDelete) return res.status(403).json({ error: 'Non autorisé.' });

    await db.query('DELETE FROM leaves WHERE id = $1', [req.params.id]);
    res.json({ success: true });

    // Signale à Teams l'annulation faite par l'agent lui-même (demande en attente ou congé approuvé)
    if (req.agent.role === 'agent' && ['pending', 'approved'].includes(leave.status)) {
      // Après la réponse : une erreur ici ne doit pas affecter la suppression déjà faite
      notifyDeletion(leave).catch(err => console.error('Notification Teams impossible :', err.message));
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

module.exports = router;
