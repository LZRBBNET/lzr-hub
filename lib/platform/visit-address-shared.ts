import { createHash } from "node:crypto";
import { sanitizeHandoffText } from "../agent/handoff.ts";
import { addressPartsFrom, addressSourceOf } from "./os-dispatch-shared.ts";

export type VisitPin = { latitude: number; longitude: number };
export type VisitAddressProof = { contractId: string; loginId: string; addressKey: string; pin?: VisitPin; reference?: string };
type Sources = { customer: Record<string, unknown>; contract: Record<string, unknown>; login?: Record<string, unknown> };
export type VisitAddressCandidate = VisitAddressProof & { street: string; number: string; registeredPin?: VisitPin };

export function visitPin(latitude: unknown, longitude: unknown): VisitPin | undefined {
  if (typeof latitude !== "number" || typeof longitude !== "number" ||
      !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0)) return undefined;
  return { latitude, longitude };
}

export function visitAddressCandidate(contractId: string, loginId: string, sources: Sources): VisitAddressCandidate | undefined {
  if (String(sources.login?.id_contrato ?? "") !== contractId || String(sources.login?.id ?? "") !== loginId) return undefined;
  const origin = addressSourceOf(sources.login?.endereco_padrao_cliente as string | undefined);
  const source = origin === "customer" ? sources.customer : origin === "contract" ? sources.contract : sources.login;
  if (!source) return undefined;
  const parts = addressPartsFrom(source, sources.login, undefined);
  if (!parts.street || !parts.number) return undefined;
  const coord = (s: string) => s.trim() ? Number(s.replace(",", ".")) : NaN;
  const registeredPin = visitPin(coord(parts.latitude), coord(parts.longitude));
  const addressKey = createHash("sha256").update(JSON.stringify([
    contractId, loginId, origin, parts.street, parts.number, parts.cityId, parts.neighborhood, parts.complement, parts.latitude, parts.longitude,
  ])).digest("hex");
  return { contractId, loginId, addressKey, street: parts.street, number: parts.number, registeredPin };
}

const clean = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");

export function distanceMeters(a: VisitPin, b: VisitPin): number {
  const radians = Math.PI / 180;
  const lat = (b.latitude - a.latitude) * radians;
  const lng = (b.longitude - a.longitude) * radians;
  const h = Math.sin(lat / 2) ** 2 + Math.cos(a.latitude * radians) * Math.cos(b.latitude * radians) * Math.sin(lng / 2) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function safeVisitReference(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const sanitized = sanitizeHandoffText(value.replace(/(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " "))
    .replace(/\[(?:EMAIL|DOCUMENTO|TELEFONE) REDACTED\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140).trim();
  return /\p{L}/u.test(sanitized) && !/^(?:sem (?:ponto de )?refer[eê]ncia|n[aã]o (?:tenho|sei))[\s.!]*$/i.test(sanitized)
    ? sanitized : undefined;
}

function splitReference(text: string): { address: string; reference?: string } {
  const explicit = /(?:^|[\s,;])(?:ponto de\s+)?refer[eê]ncia\s*[:=–-]\s*/i.exec(text);
  if (explicit) return { address: text.slice(0, explicit.index), reference: safeVisitReference(text.slice(explicit.index + explicit[0].length)) };
  const aside = /[,;\n]\s*(?=(?:perto |ao lado |em frente |atr[aá]s |vizinho |vizinha |esquina ))/i.exec(text);
  return aside ? { address: text.slice(0, aside.index), reference: safeVisitReference(text.slice(aside.index + aside[0].length)) }
    : { address: text };
}

const addressAnswer = (value: string) => clean(value)
  .replace(/\b(?:numero|n)\s+(?=\d)/g, "")
  .replace(/^(?:e na|e no|na|no|fica na|fica no) /, "");

// Sem vírgula, só interprete a expressão como referência se houver um
// endereço completo e exato antes dela. Considere também o texto inteiro:
// "Perto da Igreja" pode fazer parte do nome de um logradouro cadastrado.
export function visitAddressForms(text: string): { address: string; reference?: string }[] {
  const forms = [splitReference(text)];
  if (forms[0].address === text) {
    for (const marker of text.matchAll(/[ \t]+(?=(?:perto|ao lado|em frente|atr[aá]s|vizinh[oa]|esquina)[ \t]+)/gi)) {
      const address = text.slice(0, marker.index);
      if (!/(?:\d[\p{L}]?|s\s*\/\s*n)\s*$/iu.test(address)) continue;
      forms.push({ address, reference: safeVisitReference(text.slice(marker.index + marker[0].length)) });
    }
  }
  return forms;
}

function naturalAddressMatches(candidates: VisitAddressCandidate[], text: string) {
  const answers = new Map(visitAddressForms(text).map(form => [addressAnswer(form.address), form]));
  return candidates.flatMap(candidate => {
    const target = clean(candidate.street + " " + candidate.number);
    const form = target && answers.get(target);
    return form ? [{ candidate, reference: form.reference }] : [];
  });
}

export function confirmVisitAddress(candidates: VisitAddressCandidate[], text: string, pin?: VisitPin): VisitAddressProof | undefined {
  // Um cadastro sem coordenada pode ser justamente o endereço do pin. Não chutar.
  if (pin && (candidates.some(candidate => !candidate.registeredPin) ||
      candidates.filter(candidate => candidate.registeredPin && distanceMeters(pin, candidate.registeredPin) < 80).length !== 1)) return undefined;
  const matches = pin
    ? candidates.filter(candidate => candidate.registeredPin && distanceMeters(pin, candidate.registeredPin) <= 40)
      .map(candidate => ({ candidate, reference: splitReference(text).reference }))
    : naturalAddressMatches(candidates, text);
  if (matches.length !== 1) return undefined;
  const { candidate: { contractId, loginId, addressKey }, reference } = matches[0];
  return { contractId, loginId, addressKey, ...(pin ? { pin } : {}), ...(reference ? { reference } : {}) };
}
