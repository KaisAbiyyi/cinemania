"use client";

import Footer from "@/components/layout/Footer";
import Navbar from "@/components/layout/navbar/Navbar";
import { AppSidebar } from "@/components/layout/Sidebar";
import { ThemeProvider } from "@/components/layout/theme-provider";
import { SidebarProvider, useSidebar } from "@/components/ui/sidebar";
import { cn } from "@/lib/utils";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactNode, useState } from "react";

function MainContent({ children }: { children: ReactNode }) {
  const { state } = useSidebar();

  return (
    <main
      className={cn(
        "absolute top-0 bottom-0 right-0 left-0 flex flex-col overflow-y-auto scrollbar-thin scrollbar-thumb-primary scrollbar-track-rounded-full scrollbar-thumb-rounded-full scrollbar-corner-rounded scrollbar-w-3 scrollbar-track-transparent md:transition-[left] md:duration-200 md:ease-in-out",
        state === "collapsed"
          ? "md:left-[var(--sidebar-width-icon)]"
          : "md:left-[var(--sidebar-width)]"
      )}
    >
      <Navbar />
      <div className="flex flex-col gap-10 p-4 transition-all duration-100 ease-in md:p-6 lg:p-8 xl:p-10">
        {children}
      </div>
      <Footer />
    </main>
  );
}

export function AppShell({ children }: Readonly<{ children: ReactNode }>) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            staleTime: 60_000,
            gcTime: 5 * 60_000,
            refetchOnWindowFocus: false,
          },
        },
      })
  );

  return (
    <ThemeProvider attribute="class" defaultTheme="light">
      <QueryClientProvider client={queryClient}>
        <SidebarProvider>
          <div className="relative w-full h-svh bg-gradient-to-tl from-transparent dark:from-black via-background to-primary/5">
            <AppSidebar />
            <MainContent>{children}</MainContent>
          </div>
        </SidebarProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}
