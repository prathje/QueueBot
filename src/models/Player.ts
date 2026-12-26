import { Schema, model, Document } from 'mongoose';
import { IPlayer } from '../types';

interface IPlayerDocument extends IPlayer, Document {}

const PlayerSchema = new Schema<IPlayerDocument>(
  {
    discordId: { type: String, required: true, unique: true },
    username: { type: String, required: true },
    displayName: { type: String, required: false },
    currentQueues: [{ type: String, default: [] }],
    currentMatch: { type: String, required: false, default: null },
    queueBlockedUntil: { type: Date, required: false, default: null },
    queueBlockReason: { type: String, required: false, default: null, enum: ['ready_miss', 'match_cancelled', null] },
    readyMisses: { type: Number, required: false, default: 0 },
    lastReadyMissAt: { type: Date, required: false, default: null },
  },
  {
    timestamps: true,
  },
);

export const Player = model<IPlayerDocument>('Player', PlayerSchema);
