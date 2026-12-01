/**
 * PostCSS 설정
 *
 * Tailwind CSS v4는 별도의 tailwind.config.js 없이 CSS 파일(src/app/globals.css)에서
 * `@import "tailwindcss";`와 `@theme` 블록으로 설정한다.
 * 여기서는 Tailwind의 PostCSS 플러그인만 등록하면 된다.
 */
const config = {
  plugins: {
    // Tailwind v4 PostCSS 플러그인: 사용된 유틸리티 클래스만 골라 CSS를 생성한다.
    "@tailwindcss/postcss": {},
  },
};

export default config;
