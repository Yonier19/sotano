import mongoose, { Schema, type HydratedDocument, type Model } from 'mongoose';

export type UserRole = 'admin' | 'user';

export interface IUser {
  userId: string;
  username: string;
  usernameLower: string;
  email?: string;
  passwordHash: string;
  role: UserRole;
  /** Full per-user global settings/features (commands defaults, golem, repair, casino, etc.). */
  appState?: Record<string, unknown>;
  lastActivityAt: Date;
  createdAt: Date;
}

export type UserDocument = HydratedDocument<IUser>;

const UserSchema = new Schema<IUser>(
  {
    userId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    username: {
      type: String,
      required: true,
      unique: true,
      minlength: 3,
      maxlength: 32,
      trim: true,
    },
    usernameLower: {
      type: String,
      required: true,
      unique: true,
      index: true,
      lowercase: true,
      trim: true,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      unique: true,
      sparse: true,
      default: undefined,
    },
    passwordHash: {
      type: String,
      required: true,
    },
    role: {
      type: String,
      enum: ['admin', 'user'],
      default: 'user',
      required: true,
    },
    appState: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    lastActivityAt: {
      type: Date,
      default: () => new Date(),
    },
    createdAt: {
      type: Date,
      default: () => new Date(),
      immutable: true,
    },
  },
  {
    collection: 'users',
    versionKey: false,
  },
);

export const UserModel: Model<IUser> =
  (mongoose.models.User as Model<IUser> | undefined) ?? mongoose.model<IUser>('User', UserSchema);
