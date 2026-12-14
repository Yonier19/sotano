import mongoose, { Schema, type HydratedDocument, type Model, type Types } from 'mongoose';

export interface IPreset {
  code: string;
  name: string;
  createdBy?: Types.ObjectId | null;
  createdByUserId?: string;
  createdByUsername?: string;
  /** Commands, intervals, and non-sensitive settings only — NEVER tokens or private channels. */
  config: Record<string, unknown>;
  includesSecrets: false;
  createdAt: Date;
}

export type PresetDocument = HydratedDocument<IPreset>;

const PresetSchema = new Schema<IPreset>(
  {
    code: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    name: {
      type: String,
      default: 'Preset compartido',
      trim: true,
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    createdByUserId: {
      type: String,
      default: undefined,
      trim: true,
    },
    createdByUsername: {
      type: String,
      default: undefined,
      trim: true,
    },
    config: {
      type: Schema.Types.Mixed,
      required: true,
    },
    includesSecrets: {
      type: Boolean,
      default: false,
      immutable: true,
    },
    createdAt: {
      type: Date,
      default: () => new Date(),
      immutable: true,
    },
  },
  {
    collection: 'presets',
    versionKey: false,
  },
);

export const PresetModel: Model<IPreset> =
  (mongoose.models.Preset as Model<IPreset> | undefined) ??
  mongoose.model<IPreset>('Preset', PresetSchema);
