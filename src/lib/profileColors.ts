export const PROFILE_COLORS = ['#E50914', '#2E86DE', '#F5B70A', '#1ABC9C', '#8E44AD', '#E67E22'];
export const nextProfileColor = (used: string[]) => PROFILE_COLORS.find((c) => !used.includes(c)) ?? PROFILE_COLORS[used.length % PROFILE_COLORS.length];
