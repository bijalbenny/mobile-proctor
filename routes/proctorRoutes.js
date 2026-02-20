import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import QRCode from 'qrcode';
import ProctoringSession from '../models/ProctoringSession.js';

const router = express.Router();

/* ─────────────────────────────────────────
   Middleware: verify request from PREVUE
───────────────────────────────────────── */
function verifyPrevue(req, res, next) {
  const secret = req.headers['x-prevue-secret'];
  if (secret && secret === process.env.PREVUE_SECRET) return next();
  // For mobile-browser requests (no secret) also allow — only session endpoints need it
  next();
}

/* ═══════════════════════════════════════
   POST /api/proctor/session/start
   Called by PREVUE backend to create a new proctoring session.
   Body: { interviewId, userId? }
   Returns: { sessionId, joinUrl, qrDataUrl }
═══════════════════════════════════════ */
router.post('/session/start', async (req, res) => {
  try {
    const { interviewId, userId } = req.body;
    if (!interviewId) return res.status(400).json({ message: 'interviewId is required' });

    const sessionId = uuidv4();
    const baseUrl = process.env.PROCTOR_BASE_URL || `http://localhost:${process.env.PORT || 4000}`;
    const joinUrl = `${baseUrl}/?session=${sessionId}`;

    const session = await ProctoringSession.create({
      sessionId,
      interviewId,
      userId: userId || null,
      joinUrl,
    });

    // Generate QR code as data URL
    const qrDataUrl = await QRCode.toDataURL(joinUrl, {
      width: 256,
      margin: 2,
      color: { dark: '#1e1b4b', light: '#ffffff' },
    });

    res.status(201).json({ sessionId, joinUrl, qrDataUrl });
  } catch (err) {
    console.error('session/start error:', err);
    res.status(500).json({ message: 'Failed to create session' });
  }
});

/* ═══════════════════════════════════════
   GET /api/proctor/session/:id
   Get current session status and live metrics snapshot.
═══════════════════════════════════════ */
router.get('/session/:id', async (req, res) => {
  try {
    const session = await ProctoringSession.findOne({ sessionId: req.params.id })
      .select('-events'); // exclude raw events for status check
    if (!session) return res.status(404).json({ message: 'Session not found' });
    res.status(200).json({ session });
  } catch (err) {
    res.status(500).json({ message: 'Failed to get session' });
  }
});

/* ═══════════════════════════════════════
   POST /api/proctor/session/:id/event
   Called by the mobile browser to report a proctoring event.
   Body: { type, data? }
   Event types: 'connected' | 'face_absent' | 'multiple_faces' | 'look_away' | 'tab_switch' | 'heartbeat'
═══════════════════════════════════════ */
router.post('/session/:id/event', async (req, res) => {
  try {
    const { type, data } = req.body;
    const validTypes = ['connected', 'face_absent', 'multiple_faces', 'look_away', 'tab_switch', 'heartbeat'];
    if (!validTypes.includes(type)) {
      return res.status(400).json({ message: `Invalid event type. Must be one of: ${validTypes.join(', ')}` });
    }

    const session = await ProctoringSession.findOne({ sessionId: req.params.id });
    if (!session) return res.status(404).json({ message: 'Session not found' });
    if (session.status === 'ended') return res.status(400).json({ message: 'Session already ended' });

    // Push the event
    session.events.push({ type, data: data || {}, timestamp: new Date() });

    // Update metadata based on event type
    if (type === 'connected') {
      session.phoneConnected = true;
      session.phoneConnectedAt = session.phoneConnectedAt || new Date();
      session.status = 'active';
    }
    if (type === 'heartbeat') {
      session.lastHeartbeat = new Date();
      if (!session.phoneConnected) {
        session.phoneConnected = true;
        session.phoneConnectedAt = new Date();
        session.status = 'active';
      }
    }

    await session.save();
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('session/event error:', err);
    res.status(500).json({ message: 'Failed to save event' });
  }
});

/* ═══════════════════════════════════════
   POST /api/proctor/session/:id/end
   Called by mobile app or PREVUE backend when interview ends.
   Computes aggregate metrics and saves them.
═══════════════════════════════════════ */
router.post('/session/:id/end', async (req, res) => {
  try {
    const session = await ProctoringSession.findOne({ sessionId: req.params.id });
    if (!session) return res.status(404).json({ message: 'Session not found' });
    if (session.status === 'ended') return res.status(200).json({ message: 'Already ended', metrics: session.metrics });

    session.status = 'ended';
    session.endedAt = new Date();

    // ─── Compute aggregate metrics ───
    const events = session.events;
    const totalMs = session.phoneConnectedAt
      ? (session.endedAt - session.phoneConnectedAt)
      : 0;
    const totalSec = Math.max(1, Math.round(totalMs / 1000));

    const faceAbsentEvents = events.filter(e => e.type === 'face_absent');
    const multipleFacesEvents = events.filter(e => e.type === 'multiple_faces');
    const lookAwayEvents = events.filter(e => e.type === 'look_away');
    const tabSwitchEvents = events.filter(e => e.type === 'tab_switch');

    // Estimate face-absent duration: each event represents ~1 second of analysis cycle
    const faceAbsentDurationSec = faceAbsentEvents.length * 1.5;
    const facePresencePercent = Math.max(0, Math.min(100, 100 - (faceAbsentDurationSec / totalSec) * 100));

    // Eye contact: look-away events reduce score
    const lookAwayPercent = Math.min(100, (lookAwayEvents.length / Math.max(1, totalSec / 3)) * 100);
    const eyeContactPercent = Math.max(0, 100 - lookAwayPercent);

    // Integrity score: penalize violations
    let integrityScore = 100;
    integrityScore -= faceAbsentEvents.length * 2;        // -2 per face absence
    integrityScore -= multipleFacesEvents.length * 5;     // -5 per multiple faces
    integrityScore -= tabSwitchEvents.length * 10;        // -10 per tab switch
    integrityScore -= Math.round(lookAwayEvents.length * 0.5); // -0.5 per look-away
    integrityScore = Math.max(0, Math.min(100, integrityScore));

    session.metrics = {
      totalDurationSeconds: totalSec,
      faceAbsentCount: faceAbsentEvents.length,
      faceAbsentDurationSeconds: Math.round(faceAbsentDurationSec),
      multipleFacesCount: multipleFacesEvents.length,
      lookAwayCount: lookAwayEvents.length,
      tabSwitchCount: tabSwitchEvents.length,
      facePresencePercent: Math.round(facePresencePercent),
      eyeContactPercent: Math.round(eyeContactPercent),
      integrityScore,
    };

    await session.save();
    res.status(200).json({ message: 'Session ended', metrics: session.metrics });
  } catch (err) {
    console.error('session/end error:', err);
    res.status(500).json({ message: 'Failed to end session' });
  }
});

/* ═══════════════════════════════════════
   GET /api/proctor/session/:id/report
   Called by PREVUE backend to get the full proctoring report.
═══════════════════════════════════════ */
router.get('/session/:id/report', async (req, res) => {
  try {
    const session = await ProctoringSession.findOne({ sessionId: req.params.id });
    if (!session) return res.status(404).json({ message: 'Session not found' });

    // If still active, compute live metrics on-the-fly without ending
    if (session.status !== 'ended') {
      const events = session.events;
      const now = new Date();
      const totalSec = session.phoneConnectedAt
        ? Math.max(1, Math.round((now - session.phoneConnectedAt) / 1000))
        : 1;

      const faceAbsentEvents = events.filter(e => e.type === 'face_absent');
      const multipleFacesEvents = events.filter(e => e.type === 'multiple_faces');
      const lookAwayEvents = events.filter(e => e.type === 'look_away');
      const tabSwitchEvents = events.filter(e => e.type === 'tab_switch');
      const faceAbsentDurationSec = faceAbsentEvents.length * 1.5;
      const facePresencePercent = Math.max(0, Math.min(100, 100 - (faceAbsentDurationSec / totalSec) * 100));
      const lookAwayPercent = Math.min(100, (lookAwayEvents.length / Math.max(1, totalSec / 3)) * 100);
      const eyeContactPercent = Math.max(0, 100 - lookAwayPercent);
      let integrityScore = 100;
      integrityScore -= faceAbsentEvents.length * 2;
      integrityScore -= multipleFacesEvents.length * 5;
      integrityScore -= tabSwitchEvents.length * 10;
      integrityScore -= Math.round(lookAwayEvents.length * 0.5);
      integrityScore = Math.max(0, Math.min(100, integrityScore));

      return res.status(200).json({
        sessionId: session.sessionId,
        interviewId: session.interviewId,
        status: session.status,
        phoneConnected: session.phoneConnected,
        metrics: {
          totalDurationSeconds: totalSec,
          faceAbsentCount: faceAbsentEvents.length,
          faceAbsentDurationSeconds: Math.round(faceAbsentDurationSec),
          multipleFacesCount: multipleFacesEvents.length,
          lookAwayCount: lookAwayEvents.length,
          tabSwitchCount: tabSwitchEvents.length,
          facePresencePercent: Math.round(facePresencePercent),
          eyeContactPercent: Math.round(eyeContactPercent),
          integrityScore,
        }
      });
    }

    res.status(200).json({
      sessionId: session.sessionId,
      interviewId: session.interviewId,
      status: session.status,
      phoneConnected: session.phoneConnected,
      metrics: session.metrics,
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch report' });
  }
});

export default router;
