import mongoose from 'mongoose';

const proctorEventSchema = new mongoose.Schema({
  type: { type: String, enum: ['face_absent', 'multiple_faces', 'look_away', 'tab_switch', 'heartbeat', 'connected'], required: true },
  timestamp: { type: Date, default: Date.now },
  data: { type: mongoose.Schema.Types.Mixed, default: {} }
});

const proctorSessionSchema = new mongoose.Schema({
  sessionId: { type: String, required: true, unique: true },
  interviewId: { type: String, required: true },
  userId: { type: String, default: null },
  status: { type: String, enum: ['pending', 'active', 'ended'], default: 'pending' },
  joinUrl: { type: String },

  // Phone connection info
  phoneConnected: { type: Boolean, default: false },
  phoneConnectedAt: { type: Date, default: null },
  lastHeartbeat: { type: Date, default: null },

  // Aggregated metrics (updated on session end)
  metrics: {
    totalDurationSeconds: { type: Number, default: 0 },
    faceAbsentCount: { type: Number, default: 0 },
    faceAbsentDurationSeconds: { type: Number, default: 0 },
    multipleFacesCount: { type: Number, default: 0 },
    lookAwayCount: { type: Number, default: 0 },
    tabSwitchCount: { type: Number, default: 0 },
    facePresencePercent: { type: Number, default: 0 },
    eyeContactPercent: { type: Number, default: 0 },
    // Overall integrity score 0-100
    integrityScore: { type: Number, default: 100 },
  },

  // All raw events
  events: [proctorEventSchema],

  createdAt: { type: Date, default: Date.now },
  endedAt: { type: Date, default: null },
});

const ProctoringSession = mongoose.model('ProctoringSession', proctorSessionSchema, 'proctorSessions');
export default ProctoringSession;
