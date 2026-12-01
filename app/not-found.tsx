import Link from "next/link";

const links = [
  { href: "/", label: "Home" },
  { href: "/about", label: "About" },
  { href: "/projects", label: "Projects" },
  { href: "/blog", label: "Blog" },
];

export default function NotFound() {
  return (
    <main className="mx-auto max-w-3xl px-6 pb-24 pt-24 text-center">
      <p className="text-sm uppercase tracking-widest text-black/50 dark:text-white/50">
        404
      </p>
      <h1 className="mt-4 text-4xl font-semibold tracking-tight sm:text-5xl">
        This page doesn&apos;t exist.
      </h1>
      <p className="mx-auto mt-4 max-w-md leading-relaxed text-black/60 dark:text-white/60">
        The link may be old, or the address may have a typo.
      </p>
    </main>
  );
}