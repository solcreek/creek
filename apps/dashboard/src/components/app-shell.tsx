import { Fragment } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import {
  SidebarProvider,
  SidebarInset,
  SidebarTrigger,
  useSidebar,
} from "@solcreek/ui/components/sidebar";
import { Separator } from "@solcreek/ui/components/separator";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@solcreek/ui/components/breadcrumb";
import { useApiMode } from "@/lib/api-context";
import { crumbsFor } from "@/lib/breadcrumbs";
import { AppSidebar } from "./app-sidebar";
import { ProjectSwitcher } from "./project-switcher";

export function AppShell({ children }: { children: React.ReactNode }) {
  return (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset>
        <Header />
        <main className="flex-1 overflow-auto">{children}</main>
      </SidebarInset>
    </SidebarProvider>
  );
}

function Header() {
  // `open` is the desktop sidebar's state; on mobile the sidebar is a sheet
  // that starts closed, so the trigger must show whatever `open` says.
  const { open, isMobile } = useSidebar();
  const { pathname } = useLocation();
  const crumbs = crumbsFor(pathname, useApiMode());

  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
      {(isMobile || !open) && (
        <>
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-2 h-4" />
        </>
      )}
      <Breadcrumb className="min-w-0">
        <BreadcrumbList className="flex-nowrap gap-1.5 sm:gap-1.5">
          {crumbs.map((crumb, i) => (
            <Fragment key={i}>
              {i > 0 && <BreadcrumbSeparator />}
              <BreadcrumbItem className="min-w-0">
                {"projectSwitcher" in crumb ? (
                  // The selected project is where you are.
                  <ProjectSwitcher current />
                ) : crumb.to ? (
                  // A step above the page: never the current one, so the
                  // router must not mark it current on the pages below it.
                  <BreadcrumbLink render={<Link to={crumb.to} activeOptions={{ exact: true }} />}>
                    {crumb.label}
                  </BreadcrumbLink>
                ) : i === crumbs.length - 1 ? (
                  <BreadcrumbPage className="truncate">{crumb.label}</BreadcrumbPage>
                ) : (
                  <span className="truncate">{crumb.label}</span>
                )}
              </BreadcrumbItem>
            </Fragment>
          ))}
        </BreadcrumbList>
      </Breadcrumb>
    </header>
  );
}
