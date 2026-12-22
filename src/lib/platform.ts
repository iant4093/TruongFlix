const UA = typeof navigator === 'undefined' ? '' : navigator.userAgent;

export const IS_MAC = UA.includes('Mac');
export const IS_LINUX = UA.includes('Linux') && !UA.includes('Android');
export const IS_WINDOWS = UA.includes('Windows');
export const SUPPORTS_CLASSIC_SUBTITLES = IS_MAC || IS_LINUX;
