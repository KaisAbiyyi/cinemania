"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Search } from "lucide-react";

export default function HeroSearchBar() {
    const router = useRouter();
    const [query, setQuery] = useState("");

    // Read ?q= on client mount without calling useSearchParams(), preventing SSR
    // bailout on the statically prerendered discovery homepage.
    useEffect(() => {
        const q = new URLSearchParams(window.location.search).get("q");
        if (q) {
            setQuery(q);
        }
    }, []);

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (query.trim()) {
            router.push(`/search?q=${encodeURIComponent(query)}`);
        }
    };

    return (
        <form
            role="search"
            action="/search"
            method="GET"
            onSubmit={handleSubmit}
            className="flex gap-2 p-4 bg-indigo-950"
            aria-label="Search movies, TV shows, or people"
        >
            <Input
                type="search"
                name="q"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search for a movie, TV show, or person..."
                className="dark:bg-slate-950 bg-background text-indigo-950 dark:text-indigo-100 dark:placeholder:text-indigo-300"
                aria-label="Search input"
            />
            <Button type="submit" size="icon" aria-label="Search">
                <Search />
            </Button>
        </form>
    );
}