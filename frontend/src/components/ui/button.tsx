import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-xs font-semibold transition-all duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF477E]/65 disabled:pointer-events-none disabled:opacity-45',
  {
    variants: {
      variant: {
        primary:
          'bg-[#FF477E] text-white shadow-[0_0_16px_rgba(255,71,126,0.28)] hover:bg-[#ff5f8f] hover:shadow-[0_0_20px_rgba(255,71,126,0.45)]',
        secondary:
          'border border-white/10 bg-[#231D3A] text-[#F4F0FF] hover:border-[#00F5D4]/40 hover:bg-[#2C2549] hover:text-white',
        outline:
          'border border-white/12 bg-transparent text-[#D6CCF2] hover:border-[#FF477E]/45 hover:bg-[#FF477E]/10 hover:text-[#F4F0FF]',
        ghost: 'text-[#A699C9] hover:bg-white/[0.06] hover:text-[#F4F0FF]',
        success:
          'bg-[#00C896] text-[#091513] shadow-[0_0_14px_rgba(0,245,212,0.22)] hover:bg-[#00F5D4]',
        destructive:
          'bg-[#F43F5E] text-white shadow-[0_0_14px_rgba(244,63,94,0.28)] hover:bg-[#FB5672]',
        warning:
          'border border-amber-400/35 bg-amber-400/12 text-amber-300 hover:bg-amber-400/20',
      },
      size: {
        sm: 'h-7 px-2.5 text-[11px]',
        md: 'h-8 px-3.5 text-xs',
        lg: 'h-9 px-4 text-sm',
        icon: 'h-8 w-8 p-0',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'md',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, type = 'button', ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp
        ref={ref}
        type={asChild ? undefined : type}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';
