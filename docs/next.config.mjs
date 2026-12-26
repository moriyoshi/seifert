import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  // A static site: `next build` writes it to out/.
  output: "export",
  // No image optimisation server in a static export, and no need for sharp's native build.
  images: { unoptimized: true },
  // `next dev` would otherwise write an AGENTS.md into this package.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default withMDX(config);
