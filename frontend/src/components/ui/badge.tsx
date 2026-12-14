import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ring-1 ring-inset',
  {
    variants: {
      tone: {
        neutral: 'bg-[#231D3A] text-[#C9BEE6] ring-white/10',
        accent: 'bg-[#FF477E]/15 text-[#FF85AA] ring-[#FF477E]/35',
        cyan: 'bg-[#00F5D4]/12 text-[#00F5D4] ring-[#00F5D4]/30',
        success: 'bg-emerald-400/15 text-emerald-300 ring-emerald-400/35',
        warning: 'bg-amber-400/15 text-amber-300 ring-amber-400/35',
        danger: 'bg-rose-500/15 text-rose-300 ring-rose-500/40',
      },
    },
    defaultVariants: {
      tone: 'neutral',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, tone, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}
