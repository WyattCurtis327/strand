import { createFileRoute } from "@tanstack/react-router";
import { StrandApp } from "@/components/strand/app";

export const Route = createFileRoute("/")({ component: StrandApp });
