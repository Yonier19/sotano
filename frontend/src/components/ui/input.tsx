import * as React from 'react';
import { cn } from '../../lib/utils';

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    className={cn(
      'flex h-8 w-full rounded-lg border border-white/10 bg-[#120E21] px-3 py-1.5 text-xs text-[#F4F0FF] placeholder:text-[#7E70A6] transition-all focus:border-[#FF477E]/75 focus:outline-none focus:ring-2 focus:ring-[#FF477E]/25 disabled:cursor-not-allowed disabled:opacity-50',
      className,
    )}
    {...props}
  />
));
Input.displayName = 'Input';
