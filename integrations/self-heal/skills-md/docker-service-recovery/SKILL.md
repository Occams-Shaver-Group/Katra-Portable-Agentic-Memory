---
name: docker-service-recovery
title: Docker Service Recovery
category: troubleshooting
confidence: 0.85
status: stable
risk: mutating
executable: true
when: One or more configured services have an unhealthy container or failed health endpoint.
---

# Docker Service Recovery

## Description
Restart only configured, restart-enabled services whose container or health
check is unhealthy. Container names come from the trusted config allowlist;
the model supplies no arguments.

## Workflow
1. Read the service map from the snapshot.
2. Select at most two failed services that are marked `restart: true`.
3. Run `docker restart <container>` for each.
4. If a container is missing and `allow_compose_up` is explicitly enabled,
   run `docker compose -f <compose-file> up -d <compose-service>` instead.
5. Re-probe and report whether the service became healthy.

## Stop conditions
- No restartable failed service: return noop.
- Container restart is disabled by policy: return noop/skipped.
- Never restart data stores unless they are explicitly marked restartable.

## Critical Rules
- Never delete volumes, prune images, run migrations or change database data.
- Never pass a model-supplied container name into a command.
- Run at most the configured mutation budget per tick and respect cooldown.
