import { render, type RenderOptions } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRouter } from "@tanstack/react-router";
import type { ReactElement } from "react";
import { ApiProvider } from "@/lib/api-context";
import { routeTree } from "@/routeTree.gen";

type CacheOptions = {
  /**
   * "app": cache as the app does (main.tsx's staleTime, TanStack's default
   * gcTime), so data a missed invalidation leaves behind shows, as it would in
   * the browser. Default: nothing is kept between mounts.
   */
  cache?: "app";
};

function createTestQueryClient({ cache }: CacheOptions = {}) {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        ...(cache === "app" ? { staleTime: 5_000 } : { gcTime: 0 }),
      },
    },
  });
}

export function renderWithProviders(ui: ReactElement, options?: Omit<RenderOptions, "wrapper">) {
  const queryClient = createTestQueryClient();

  function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  return {
    ...render(ui, { wrapper: Wrapper, ...options }),
    queryClient,
  };
}

/** Render the full dashboard router in memory for integration and UI interaction tests. */
export function renderDashboardApp(initialPath = "/projects", opts: CacheOptions = {}) {
  const queryClient = createTestQueryClient(opts);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    context: { queryClient },
  });

  const result = render(
    <ApiProvider>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiProvider>,
  );

  return {
    ...result,
    queryClient,
    router,
  };
}
