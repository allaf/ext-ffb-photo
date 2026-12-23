const MENU_ID = "download-ffboxe-licensee-picture";
const PROFILE_URL_PATTERN =
  "https://extranet.ffboxe.com/personnes/fiche/*/infos*";
const MAX_PARALLEL_JOBS = 3;
const APPS_SCRIPT_TIMEOUT_MS = 60000;
let photoProcessingInProgress = false;
let palmaresProcessingInProgress = false;

browser.runtime.onInstalled.addListener(async () => {
  await browser.storage.local.remove(["username", "password"]);
  await browser.menus.removeAll();

  browser.menus.create({
    id: MENU_ID,
    title: "Télécharger la photo du licencié",
    contexts: ["page", "image"],
    documentUrlPatterns: [PROFILE_URL_PATTERN]
  });

  browser.menus.create({
    id: "search-rpps",
    title: "Rechercher le RPPS",
    contexts: ["editable"],
    documentUrlPatterns: ["https://extranet.ffboxe.com/*"],
    visible: false
  });

});

browser.menus.onClicked.addListener(async (info, tab) => {

  if (info.menuItemId === "search-rpps") {
    const name = await getSelectedDoctor(info, tab);
    if (!name) return;

    try {
      const matches = await searchDoctorRpps(name);

      if (matches.length === 1) {
        const rpps = matches[0];
        await navigator.clipboard.writeText(rpps);
        await notify("RPPS copié", `${rpps} — prêt à coller avec Ctrl+V.`);
      } else {
        await notify(
            "Recherche RPPS",
            matches.length
                ? "Plusieurs médecins correspondent. Aucun numéro n’a été choisi."
                : "Aucun médecin trouvé pour ce nom."
        );
      }
    } catch (error) {
      await notify("Recherche RPPS impossible", error.message);
    }
    return;
  }

  if (info.menuItemId !== MENU_ID || !tab?.id) {
    return;
  }

  try {
    const picture = await browser.tabs.sendMessage(tab.id, {
      type: "GET_LICENSEE_PICTURE"
    });

    if (!picture?.ok) {
      await notify(
          "Téléchargement impossible",
          picture?.error || "Photo introuvable sur cette fiche."
      );
      return;
    }

    await browser.downloads.download({
      url: picture.imageUrl,
      filename: picture.filename,
      conflictAction: "overwrite",
      saveAs: false
    });

    await notify(
      "Photo téléchargée",
      `${picture.filename} a été enregistré dans Téléchargements/FFBoxe.`
    );
  } catch (error) {
    console.error("Échec du téléchargement FFBoxe", error);
    await notify(
      "Téléchargement impossible",
      error?.message || "Une erreur inconnue est survenue."
    );
  }
});

browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "PROCESS_PENDING_JOBS") {
    return processPendingJobsOnce();
  }

  if (message?.type === "FILL_PENDING_REGISTRATION") {
    return fillPendingRegistration();
  }

  if (message?.type === "TEST_APPS_SCRIPT") {
    return testAppsScriptConnection(message.settings);
  }

  if (message?.type === "PROCESS_PENDING_PALMARES") {
    return processPendingPalmaresOnce();
  }

  return undefined;
});

async function processPendingJobsOnce() {
  if (photoProcessingInProgress) {
    return { ok: true, skipped: true };
  }

  photoProcessingInProgress = true;

  try {
    const settings = await loadSettings();

    if (!settings.appsScriptUrl || !settings.apiToken) {
      return {
        ok: false,
        configurationMissing: true,
        error: "Configure l’URL Apps Script et le jeton dans les préférences."

      };
    }

    const pending = await getPendingJobs(settings);
    let processed = 0;
    let failed = 0;

    for (let index = 0; index < pending.length; index += MAX_PARALLEL_JOBS) {
      const batch = pending.slice(index, index + MAX_PARALLEL_JOBS);
      const results = await Promise.all(// NOSONAR — attendre la fin du lot pour rester à 3 photos en parallèle.
        batch.map((job) => processSheetJob(job, settings))
      );

      processed += results.filter((result) => result.ok).length;
      failed += results.filter((result) => !result.ok).length;
    }

    return {
      ok: true,
      found: pending.length,
      processed,
      failed
    };
  } catch (error) {
    console.error("Échec de la synchronisation Google Sheet", error);
    return { ok: false, error: error.message };
  } finally {
    photoProcessingInProgress = false;
  }
}

async function processSheetJob(pendingJob, settings) {
  let claimedJob;

  try {
    const claimResponse = await postAppsScript(settings, {
      action: "claimJob",
      requestId: pendingJob.requestId
    });

    claimedJob = claimResponse.job;

    const picture = await fetchLicenseePicture(claimedJob.userId);

    await postAppsScript(settings, {
      action: "uploadPicture",
      requestId: claimedJob.requestId,
      userId: claimedJob.userId,
      mimeType: picture.mimeType,
      imageBase64: picture.imageBase64
    });

    return { ok: true };
  } catch (error) {
    console.error(`Échec de la demande ${pendingJob.requestId}`, error);

    const requestId = claimedJob?.requestId || pendingJob.requestId;

    try {
      await postAppsScript(settings, {
        action: "failJob",
        requestId,
        error: error.message
      });
    } catch (reportError) {
      console.error("Impossible de signaler l’erreur à Apps Script", reportError);
    }

    await notify(
      "Synchronisation impossible",
      `Licence ${pendingJob.userId} : ${error.message}`
    );

    return { ok: false, error: error.message };
  }
}

async function getPendingJobs(settings) {
  const url = new URL(settings.appsScriptUrl);
  url.searchParams.set("action", "pendingJobs");
  url.searchParams.set("token", settings.apiToken);

  const response = await fetchWithTimeout(url.toString(), {
    method: "GET",
    credentials: "include",
    redirect: "follow",
    cache: "no-store"
  });

  const data = await parseJsonResponse(response);

  if (!data.success) {
    throw new Error(data.error || "Apps Script a refusé la demande.");
  }

  return Array.isArray(data.jobs) ? data.jobs : [];
}

async function fillPendingRegistration() {
  try {
    const settings = await loadSettings();

    if (!settings.appsScriptUrl || !settings.apiToken) {
      return {ok: false, error: "Configure l’URL Apps Script et le jeton dans les préférences."};
    }

    const registration = await getPendingRegistration(settings);

    if (!registration) {
      return {
        ok: false,
        error: "Aucune inscription FFB préparée. Prépare d’abord une ligne ENFANTS dans Google Sheets."
      };
    }

    const tabs = await browser.tabs.query({
      active: true,
      currentWindow: true
    });
    const tab = tabs[0];

    const isFfb = tab?.url?.startsWith("https://extranet.ffboxe.com/");
    const isKombatHub = tab?.url?.startsWith("https://www-kombathub-pro.filesusr.com/");

    if (tab?.id == null || (!isFfb && !isKombatHub)) {
      return {
        ok: false,
        error: "Ouvre le formulaire FFBoxe ou KombatHub dans l’onglet actif."
      };
    }

    if (isKombatHub) {
      registration.licenseNumber = await readFfbLicenseNumber(registration.ffbProfileUrl);
    }

    const result = await browser.tabs.sendMessage(tab.id, {
      type: isKombatHub ? "FILL_KOMBATHUB_REGISTRATION" : "FILL_FFB_REGISTRATION",
      registration
    });

    if (!result?.ok) {
      return {ok: false, error: result?.error || "Le formulaire n’a pas pu être rempli."};
    }

    return result;
  } catch (error) {
    console.error("Échec du remplissage de l’inscription", error);
    return { ok: false, error: error.message };
  }
}

async function getPendingRegistration(settings) {
  const url = new URL(settings.appsScriptUrl);
  url.searchParams.set("action", "pendingRegistration");
  url.searchParams.set("token", settings.apiToken);

  const response = await fetchWithTimeout(url.toString(), {
    method: "GET",
    credentials: "include",
    redirect: "follow",
    cache: "no-store"
  });

  const data = await parseJsonResponse(response);

  if (!data.success) {
    throw new Error(data.error || "Apps Script a refusé la demande.");
  }

  return data.registration || null;
}

async function postAppsScript(settings, payload) {
  const response = await fetchWithTimeout(settings.appsScriptUrl, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "text/plain;charset=utf-8"
    },
    body: JSON.stringify({
      ...payload,
      token: settings.apiToken
    }),
    redirect: "follow"
  });

  const data = await parseJsonResponse(response);

  if (!data.success) {
    throw new Error(data.error || "Erreur retournée par Apps Script.");
  }

  return data;
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    APPS_SCRIPT_TIMEOUT_MS
  );

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(
        "Apps Script ne répond pas après 60 secondes. Vérifie le déploiement et les autorisations."
      );
    }

    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function parseJsonResponse(response) {
  const text = await response.text();

  if (!response.ok) {
    throw new Error(`Erreur HTTP ${response.status} : ${text.slice(0, 200)}`);
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      "La réponse Apps Script n’est pas du JSON. Vérifie l’URL /exec et les droits du déploiement."
    );
  }
}

async function fetchLicenseePicture(userId) {
  const profileUrl =
    `https://extranet.ffboxe.com/personnes/fiche/${encodeURIComponent(userId)}/infos`;

  const pageResponse = await fetch(profileUrl, {
    credentials: "include",
    redirect: "follow",
    cache: "no-store"
  });

  const pageHtml = await pageResponse.text();

  if (isLoginPage(pageResponse.url, pageHtml)) {
    throw new Error("Session FFBoxe expirée. Connecte-toi au site puis relance la demande.");
  }

  const document = new DOMParser().parseFromString(pageHtml, "text/html");
  const image = document.querySelector("img.border-white.rounded-circle");
  const source = image?.getAttribute("src");

  if (!source) {
    throw new Error("Photo introuvable sur la fiche licencié.");
  }

  if (source.includes("/elicence-core")) {
    throw new Error("Ce licencié utilise la photo par défaut.");
  }

  const imageUrl = new URL(source, pageResponse.url).href;
  const imageResponse = await fetch(imageUrl, {
    credentials: "include",
    redirect: "follow",
    cache: "no-store"
  });

  if (!imageResponse.ok) {
    throw new Error(`Téléchargement de l’image refusé (${imageResponse.status}).`);
  }

  const blob = await imageResponse.blob();

  if (!blob.type.startsWith("image/")) {
    throw new Error("Le fichier reçu n’est pas une image.");
  }

  return {
    mimeType: blob.type || "image/jpeg",
    imageBase64: await blobToBase64(blob)
  };
}

function isLoginPage(url, html) {
  return (
    url.includes("/auth/login") ||
    /<form[^>]+(?:action=["'][^"']*\/auth\/login|id=["'][^"']*login)/i.test(html)
  );
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Lecture de l’image impossible."));
    reader.onload = () => {
      const dataUrl = reader.result;
      if (typeof dataUrl !== "string") {
        reject(new Error("Le résultat de lecture de l’image n’est pas une URL de données."));
        return;
      }
      resolve(dataUrl.substring(dataUrl.indexOf(",") + 1));
    };
    reader.readAsDataURL(blob);
  });
}

async function loadSettings() {
  return browser.storage.local.get({
    appsScriptUrl: "",
    apiToken: ""
  });
}

async function testAppsScriptConnection(settings) {
  try {
    const jobs = await getPendingJobs(settings);
    return { ok: true, pendingJobs: jobs.length };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function notify(title, message) {
  await browser.notifications.create({
    type: "basic",
    iconUrl: browser.runtime.getURL("icons/icon.svg"),
    title,
    message
  });
}


async function processPendingPalmaresOnce() {
  if (palmaresProcessingInProgress) {
    return { ok: true, skipped: true };
  }

  palmaresProcessingInProgress = true;

  try {
    const settings = await loadSettings();

    if (!settings.appsScriptUrl || !settings.apiToken) {
      return {
        ok: false,
        error: "Configure l’URL Apps Script et le jeton dans les préférences."
      };
    }

    const jobs = await getPendingPalmares(settings);
    let processed = 0;
    let failed = 0;

    // Traite une seule fiche à la fois pour limiter les requêtes simultanées.
    for (const job of jobs) {
      const result = await processPalmaresJob(job, settings); // NOSONAR — une seule fiche à la fois.

      if (result.ok) {
        processed += 1;
      } else {
        failed += 1;
      }
    }

    return {
      ok: true,
      found: jobs.length,
      processed,
      failed
    };
  } catch (error) {
    console.error("Échec du traitement de la file palmarès", error);
    return { ok: false, error: error.message };
  } finally {
    palmaresProcessingInProgress = false;
  }
}

async function getPendingPalmares(settings) {
  const url = new URL(settings.appsScriptUrl);
  url.searchParams.set("action", "pendingPalmares");
  url.searchParams.set("token", settings.apiToken);

  const response = await fetchWithTimeout(url.toString(), {
    method: "GET",
    credentials: "include",
    redirect: "follow",
    cache: "no-store"
  });

  const data = await parseJsonResponse(response);

  if (!data.success) {
    throw new Error(data.error || "Apps Script a refusé la demande palmarès.");
  }

  return Array.isArray(data.jobs) ? data.jobs : [];
}

async function processPalmaresJob(pendingJob, settings) {
  let job = pendingJob;

  try {
    const claim = await postAppsScript(settings, {
      action: "claimPalmares",
      requestId: pendingJob.requestId
    });

    job = claim.job || pendingJob;

    const palmares = await fetchAndParsePalmares(job.userId);

    await postAppsScript(settings, {
      action: "completePalmares",
      requestId: job.requestId,
      userId: job.userId,
      palmares
    });

    return { ok: true };
  } catch (error) {
    console.error(
        `Échec du palmarès pour la demande ${pendingJob.requestId}`,
        error
    );

    try {
      await postAppsScript(settings, {
        action: "failPalmares",
        requestId: job.requestId || pendingJob.requestId,
        error: error.message
      });
    } catch (reportError) {
      console.error(
          "Impossible de signaler l’échec du palmarès à Apps Script",
          reportError
      );
    }

    return { ok: false, error: error.message };
  }
}

async function fetchAndParsePalmares(userId) {
  if (!userId) {
    throw new Error("L’identifiant du boxeur est absent de la demande.");
  }

  const url =
      `https://extranet.ffboxe.com/personnes/fiche/` +
      `${encodeURIComponent(userId)}/palmares`;

  const response = await fetch(url, {
    credentials: "include",
    redirect: "follow",
    cache: "no-store"
  });

  const html = await response.text();

  if (!response.ok) {
    throw new Error(`La fiche palmarès répond avec HTTP ${response.status}.`);
  }

  if (isLoginPage(response.url, html)) {
    throw new Error(
        "Session FFBoxe expirée. Connecte-toi au site puis relance la demande."
    );
  }

  const doc = new DOMParser().parseFromString(html, "text/html");

  return parsePalmaresDocument(doc);
}

function parsePalmaresDocument(doc) {
  const table = doc.getElementById("tableCarrière");

  if (!table) {
    throw new Error("Le tableau Carrière du palmarès n’a pas été trouvé.");
  }

  const rows = Array.from(table.querySelectorAll("tbody tr"));

  const rowForLabel = (label) =>
    rows.find(
      (row) =>
        row.querySelector("td.text-left")?.textContent.trim() === label
    );

  const numericValue = (cell) => {
    const text = (cell?.textContent || "").replace(/[\s\u00a0]/g, "");
    const value = Number.parseInt(text, 10);
    return Number.isFinite(value) ? value : 0;
  };

  const baCell = (row, side) => {
    if (!row) {
      return null;
    }

    const selector =
      side === "V"
        ? "td.colonne-type-combat-ba.big-border-left"
        : "td.colonne-type-combat-ba.big-border-right";

    return row.querySelector(selector);
  };

  const baCombinedCell = (row) =>
    row?.querySelector(
      "td.colonne-type-combat-ba.big-border-left.big-border-right"
    ) || null;

  const resultRows = ["KO", "Aux points", "Avant limite", "Walkover"];

  const wins = resultRows.reduce(
    (total, label) =>
      total + numericValue(baCell(rowForLabel(label), "V")),
    0
  );

  const losses = resultRows.reduce(
    (total, label) =>
      total + numericValue(baCell(rowForLabel(label), "D")),
    0
  );

  const draws = numericValue(baCombinedCell(rowForLabel("Match nul")));

  const totalRow = rowForLabel("Total combats");
  const totalFromTable = numericValue(baCombinedCell(totalRow));
  const fights = totalRow ? totalFromTable : wins + losses + draws;

  return `${wins}-${losses}-${draws} (${fights} cbts)`;
}


async function getSelectedDoctor(info, tab) {
  if (tab?.id == null || info.targetElementId == null || !info.editable) {
    return "";
  }

  return browser.tabs.sendMessage(tab.id, {
    type: "GET_SELECTED_DOCTOR",
    targetElementId: info.targetElementId
  }, { frameId: info.frameId ?? 0 }).catch(() => "");
}

let rppsMenuVersion = 0;

browser.menus.onHidden.addListener(() => {
  rppsMenuVersion += 1;
  void browser.menus.update("search-rpps", { visible: false });
});

browser.menus.onShown.addListener(async (info, tab) => {
  const version = ++rppsMenuVersion;
  const name = await getSelectedDoctor(info, tab);
  if (version !== rppsMenuVersion) return;

  await browser.menus.update("search-rpps", { visible: Boolean(name) });
  await browser.menus.refresh();
});


async function searchDoctorRpps(selectedName) {
  const name = selectedName.trim().replace(/^(?:dr\.?|docteur)\s+/i, "");
  const parts = name.split(/\s+/);
  const given = parts.length > 1 ? parts.shift() : "";
  const family = parts.join(" ");

  if (!family) return [];

  const { ansApiKey } = await browser.storage.local.get({ ansApiKey: "" });
  if (!ansApiKey) {
    throw new Error("Renseigne la clé Annuaire Santé dans les préférences.");
  }

  const url = new URL("https://gateway.api.esante.gouv.fr/fhir/v2/Practitioner");
  url.searchParams.set("name:family", family);
  if (given) url.searchParams.set("name:given", given);
  url.searchParams.set("qualification-code", "10");
  url.searchParams.set("_count", "25");

  const response = await fetch(url, {
    headers: {
      "ESANTE-API-KEY": ansApiKey,
      Accept: "application/fhir+json"
    },
    redirect: "error",
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(`Annuaire Santé : erreur HTTP ${response.status}.`);
  }

  const bundle = await response.json();

  if (bundle.link?.some(({ relation }) => relation === "next")) {
    throw new Error("Trop de résultats. Sélectionne le prénom et le nom complets.");
  }

  const numbers = new Set();

  for (const { resource } of bundle.entry ?? []) {
    if (resource?.resourceType !== "Practitioner") continue;
    const rpps = getRpps(resource);
    if (rpps) numbers.add(rpps);
  }

  return [...numbers];
}

function getRpps(practitioner) {
  const identifiers = practitioner.identifier ?? [];

  const explicit = identifiers.find(({ type, value }) =>
      /^\d{11}$/.test(value) &&
      type?.coding?.some(({ code }) => code === "RPPS")
  );
  if (explicit) return explicit.value;

  const nationalId = identifiers.find(({ system, value }) =>
      system === "urn:oid:1.2.250.1.71.4.2.1" &&
      /^8\d{11}$/.test(value)
  );
  return nationalId?.value.slice(1);
}


async function readFfbLicenseNumber(profileUrl) {
  if (!profileUrl) return "";

  try {
    const url = new URL(profileUrl);
    const isFfbProfile = (page) =>
        page.origin === "https://extranet.ffboxe.com" &&
        /^\/personnes\/fiche\/[^/]+(?:\/|$)/.test(page.pathname);

    if (!isFfbProfile(url)) return "";

    const response = await fetch(url.href, {
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout(8000)
    });

    if (!response.ok || !isFfbProfile(new URL(response.url))) return "";

    const html = await response.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const numbers = Array.from(
        doc.querySelectorAll(
            ".d-flex.align-items-center.justify-content-center > span.badge.badge-primary.mr-1"
        ),
        (badge) => badge.textContent.trim()
    ).filter((value) => /^\d+$/.test(value));

    return numbers.length === 1 ? numbers[0] : "";
  } catch {
    // Une fiche inaccessible ne doit pas bloquer le préremplissage.
    return "";
  }
}


// completion médecin
browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "SUGGEST_RPPS_DOCTORS") {
    return suggestRppsDoctors(message.query);
  }
  return undefined;
});

async function suggestRppsDoctors(rawQuery) {
  const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
  if (query.length < 3 || query.length > 80) return [];

  const { ansApiKey } = await browser.storage.local.get({ ansApiKey: "" });
  if (!ansApiKey) {
    throw new Error("Renseigne la clé Annuaire Santé dans les préférences.");
  }

  const url = new URL("https://gateway.api.esante.gouv.fr/fhir/v2/Practitioner");
  // Échappe les caractères spéciaux des paramètres de recherche FHIR.
  url.searchParams.set("name:family", query.replace(/[\\,$|]/g, String.raw`\$&`));
  url.searchParams.set("qualification-code", "10");
  url.searchParams.set("_count", "10");

  const response = await fetch(url, {
    headers: {
      "ESANTE-API-KEY": ansApiKey,
      Accept: "application/fhir+json"
    },
    redirect: "error",
    signal: AbortSignal.timeout(8000)
  });

  if (!response.ok) {
    throw new Error(`Annuaire Santé : erreur HTTP ${response.status}.`);
  }

  const bundle = await response.json();
  const suggestions = new Map();

  for (const { resource } of bundle.entry ?? []) {
    if (resource?.resourceType !== "Practitioner") continue;

    const rpps = getRpps(resource);
    const name = resource.name?.[0];
    const label = [...(name?.given ?? []), name?.family]
        .filter(Boolean).join(" ") || name?.text;

    if (rpps && label) suggestions.set(rpps, { rpps, label });
  }

  return [...suggestions.values()].slice(0, 10);
}
