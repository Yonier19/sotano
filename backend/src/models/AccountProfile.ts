import mongoose, { Schema, type HydratedDocument, type Model, type Types } from 'mongoose';

export interface IAccountCommandState {
  commandId: string;
  name: string;
  commandText: string;
  intervalSec: number;
  botTarget: string;
  enabled: boolean;
  autoConfirmButton: boolean;
  buttonKeywords: string[];
  buttonCustomIds: string[];
  chainAfterId: string | null;
  chainDelayMinSec: number;
  chainDelayMaxSec: number;
  lastExecutedAt: number | null;
  nextRunAt: number | null;
  successCount: number;
  failureCount: number;
  buttonsConfirmedCount: number;
  lastStatus: string | null;
  lastReason: string | null;
}

export interface IAccountProfile {
  userId: Types.ObjectId;
  ownerUserId: string;
  accountId: string;
  name: string;
  encryptedToken: string;
  channelId: string;
  isActive: boolean;
  enabled: boolean;
  pausedByCaptcha: boolean;
  isDonor: boolean;
  nekotinaEnabled: boolean;
  sotanoEnabled: boolean;
  commandOverrides: Record<string, unknown>;
  customCommands: Record<string, unknown>[];
  commands: IAccountCommandState[];
  createdAt?: Date;
  updatedAt?: Date;
}

export type AccountProfileDocument = HydratedDocument<IAccountProfile>;

const AccountCommandStateSchema = new Schema<IAccountCommandState>(
  {
    commandId: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    commandText: { type: String, required: true, trim: true },
    intervalSec: { type: Number, required: true, min: 1 },
    botTarget: { type: String, default: 'Nekotina' },
    enabled: { type: Boolean, default: true },
    autoConfirmButton: { type: Boolean, default: false },
    buttonKeywords: { type: [String], default: [] },
    buttonCustomIds: { type: [String], default: [] },
    chainAfterId: { type: String, default: null },
    chainDelayMinSec: { type: Number, default: 0 },
    chainDelayMaxSec: { type: Number, default: 0 },
    lastExecutedAt: { type: Number, default: null },
    nextRunAt: { type: Number, default: null },
    successCount: { type: Number, default: 0 },
    failureCount: { type: Number, default: 0 },
    buttonsConfirmedCount: { type: Number, default: 0 },
    lastStatus: { type: String, default: null },
    lastReason: { type: String, default: null },
  },
  { _id: false },
);

const AccountProfileSchema = new Schema<IAccountProfile>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    ownerUserId: {
      type: String,
      required: true,
      index: true,
      trim: true,
    },
    accountId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    encryptedToken: {
      type: String,
      default: '',
    },
    channelId: {
      type: String,
      default: '',
      trim: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    enabled: {
      type: Boolean,
      default: true,
    },
    pausedByCaptcha: {
      type: Boolean,
      default: false,
    },
    isDonor: {
      type: Boolean,
      default: false,
    },
    nekotinaEnabled: {
      type: Boolean,
      default: true,
    },
    sotanoEnabled: {
      type: Boolean,
      default: true,
    },
    commandOverrides: {
      type: Schema.Types.Mixed,
      default: {},
    },
    customCommands: {
      type: Schema.Types.Mixed,
      default: [],
    },
    commands: {
      type: [AccountCommandStateSchema],
      default: [],
    },
  },
  {
    collection: 'account_profiles',
    timestamps: true,
    versionKey: false,
  },
);

export const AccountProfileModel: Model<IAccountProfile> =
  (mongoose.models.AccountProfile as Model<IAccountProfile> | undefined) ??
  mongoose.model<IAccountProfile>('AccountProfile', AccountProfileSchema);
