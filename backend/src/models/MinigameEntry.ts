import mongoose, { Schema, type HydratedDocument, type Model } from 'mongoose';

export type MinigameCategory = 'trivia' | 'emoji' | 'pelicula' | 'anime';
export type MinigameEntrySource = 'gemini' | 'manual' | 'auto-learned';

export interface IMinigameEntry {
  category: MinigameCategory;
  normalizedQuestion: string;
  question: string;
  answer: string;
  source?: MinigameEntrySource;
  createdAt?: Date;
  updatedAt?: Date;
}

export type MinigameEntryDocument = HydratedDocument<IMinigameEntry>;

const MinigameEntrySchema = new Schema<IMinigameEntry>(
  {
    category: {
      type: String,
      enum: ['trivia', 'emoji', 'pelicula', 'anime'],
      required: true,
      index: true,
    },
    normalizedQuestion: {
      type: String,
      required: true,
      index: true,
      trim: true,
    },
    question: {
      type: String,
      required: true,
      trim: true,
    },
    answer: {
      type: String,
      required: true,
      trim: true,
    },
    source: {
      type: String,
      enum: ['gemini', 'manual', 'auto-learned'],
      default: 'manual',
    },
  },
  {
    collection: 'minigame_entries',
    timestamps: true,
    versionKey: false,
  },
);

// Fast lookup and guaranteed uniqueness per (category, normalizedQuestion)
MinigameEntrySchema.index({ category: 1, normalizedQuestion: 1 }, { unique: true });

export const MinigameEntryModel: Model<IMinigameEntry> =
  (mongoose.models.MinigameEntry as Model<IMinigameEntry> | undefined) ??
  mongoose.model<IMinigameEntry>('MinigameEntry', MinigameEntrySchema);
