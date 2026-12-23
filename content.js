const PICTURE_SELECTOR = "img.border-white.rounded-circle";


// listener right-click search rpps
browser.runtime.onMessage.addListener((message) => {
  if (message?.type !== "GET_SELECTED_DOCTOR") return;

  const input = browser.menus.getTargetElement(message.targetElementId);

  if (!input?.matches('input[type="text"][name$="_certificat_medecin"]')) {
    return Promise.resolve("");
  }

  return Promise.resolve(
      input.value.slice(input.selectionStart, input.selectionEnd).trim()
  );
});

browser.runtime.onMessage.addListener((message) => {
  if (message?.type === "GET_LICENSEE_PICTURE") {
    return Promise.resolve(getLicenseePicture());
  }

  if (message?.type === "FILL_FFB_REGISTRATION") {
    return fillFfbRegistration(message.registration);
  }

  return undefined;
});

function getLicenseePicture() {
  const userId = extractUserId(window.location.pathname);

  if (!userId) {
    return {
      ok: false,
      error: "Le numéro du licencié est absent de l’adresse de la page."
    };
  }

  const image = document.querySelector(PICTURE_SELECTOR);
  const imageUrl = image?.currentSrc || image?.src;

  if (!imageUrl) {
    return {
      ok: false,
      error: "La photo du licencié n’a pas été trouvée sur la page."
    };
  }

  if (imageUrl.includes("/elicence-core")) {
    return {
      ok: false,
      error: "Ce licencié utilise la photo par défaut."
    };
  }

  const extension = extractExtension(imageUrl);

  return {
    ok: true,
    userId,
    imageUrl,
    filename: `FFBoxe/licencie_${sanitizeFilename(userId)}.${extension}`
  };
}

async function fillFfbRegistration(data) {

  if (!data) {
    return { ok: false, error: "Aucune donnée d’inscription reçue." };
  }

  if (!document.querySelector("#mainForm")) {
    return {
      ok: false,
      error: "Le formulaire d’inscription FFBoxe n’est pas ouvert dans cet onglet."
    };
  }

  try {

    setValue('select[name="civilite"]', 'M');
    setValue('input[name="nom"]', data.lastName);
    setValue('input[name="prenom"]', data.firstName);
    setValue('input[name="nom_naissance"]', data.lastName);
    setValue('input[name="ddn"]', data.birthDate, true);

    setValue('input[name="adresse[mail]"]', data.email);
    setValue('input[name="adresse[tel]"]', data.phone);

    setValue("#representant_legal_nom", data.parentLastName || data.lastName);
    setValue("#representant_legal_prenom", data.parentFirstName);
    setValue("#representant_legal_telephone", data.phone);
    setValue("#representant_legal_mail", data.email);

    setValue('input[name="adresse[code_postal]"]', data.postalCode || "34000", true);

    checkRadio('input[type="radio"][name="autorisation_legale"][value="1"]');
    checkRadio('input[type="radio"][name="autorisation_utilisation_donnees"][value="1"]');
    checkRadio('input[type="radio"][name="autorisation_offre_com"][value="0"]');
    checkRadio('input[type="radio"][name="autorisation_newsletter"][value="0"]');

    await selectCommune(data.city || "MONTPELLIER");

    const pays = 'select[name="ddn_lieu_pays"]';
    const departement = 'select[name="id_departement_naissance"]';
    const commune = 'select[name="id_commune_naissance"]';
    selectValue(pays, '250');
    await waitForSelectOption(departement, '35');
    selectValue(departement, '35');
    await waitForSelectOption(commune, '15250');
    selectValue(commune, '15250');

    return {
      ok: true,
      firstName: data.firstName,
      lastName: data.lastName
    };
  } catch (error) {
    console.error("Remplissage inscription FFBoxe impossible", error);
    return { ok: false, error: error.message };
  }
}

function selectValue(selector, value) {
  const select = document.querySelector(selector);
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function waitForSelectOption(selector, value, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const expectedValue = String(value);
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(check, 100);

    check(); // Vérifie immédiatement, sans attendre le premier tick.

    function check() {
      const select = document.querySelector(selector);
      const optionExists = select && !select.disabled &&
          Array.from(select.options).some(option => option.value === expectedValue);

      if (optionExists) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        reject(new Error(`L’option ${expectedValue} n’est pas apparue dans ${selector}`));
      }
    }
  });
}

function checkRadio(selector) {
  const radio = document.querySelector(selector);
  if (!radio) {
    console.warn(`Bouton radio introuvable : ${selector}`);
    return;
  }
  if (!radio.checked) radio.click();
}


function setValue(selector, value, blur = false) {
  const element = document.querySelector(selector);

  if (!element) {
    throw new Error(`Champ introuvable : ${selector}`);
  }

  element.focus();
  element.value = value ?? "";
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));

  if (blur) {
    element.dispatchEvent(new Event("blur", { bubbles: true }));
  }
}

function waitForCommuneOption(normalizedCity, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(check, 200);

    check();

    function check() {
      const select = document.querySelector('select[name="adresse[commune_liste]"]');
      const option = select && !select.disabled
          ? Array.from(select.options).find(
              (candidate) =>
                  candidate.value &&
                  normalizeText(candidate.textContent).includes(normalizedCity)
          )
          : undefined;

      if (option) {
        clearInterval(timer);
        resolve({ select, option });
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        resolve(null);
      }
    }
  });
}

async function selectCommune(city) {
  const normalizedCity = normalizeText(city);
  if (!normalizedCity) {
    throw new Error("La commune est vide.");
  }

  const match = await waitForCommuneOption(normalizedCity);

  if (match) {
    const { select, option } = match;
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }

  const freeTextSelector = 'input[name="adresse[commune_libre]"]';
  const freeText = document.querySelector(freeTextSelector);

  if (freeText && !freeText.disabled) {
    setValue(freeTextSelector, city);
    return;
  }

  throw new Error(`La commune ${city} n’a pas été chargée après le code postal.`);
}

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractUserId(pathname) {
  const match = pathname.match(/\/personnes\/fiche\/([^/]+)\//);
  return match ? decodeURIComponent(match[1]) : null;
}

function extractExtension(imageUrl) {
  try {
    const pathname = new URL(imageUrl, window.location.href).pathname;
    const match = /\.([a-zA-Z0-9]{2,5})$/.exec(pathname);
    const extension = match?.[1]?.toLowerCase();

    if (["jpg", "jpeg", "png", "webp", "gif"].includes(extension)) {
      return extension;
    }
  } catch (error) {
    console.warn("Extension de la photo indéterminable", error);
  }

  return "jpg";
}

function sanitizeFilename(value) {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}


// completion médecin
const RPPS_DOCTOR_SELECTOR = 'input[type="text"][name$="_certificat_medecin"]';
let rppsSuggestionTimer;
let rppsSuggestionVersion = 0;
let rppsSuggestionList;

function closeRppsSuggestions() {
  clearTimeout(rppsSuggestionTimer);
  rppsSuggestionVersion += 1;
  rppsSuggestionList?.remove();
  rppsSuggestionList = undefined;
}

function setCertificateField(field, value) {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

document.addEventListener("input", (event) => {
  const doctor = event.target;
  if (!(doctor instanceof HTMLInputElement) ||
      !doctor.matches(RPPS_DOCTOR_SELECTOR)) return;

  closeRppsSuggestions();
  if (!event.isTrusted || event.isComposing) return;

  const query = doctor.value.trim();
  if (query.length < 3) return;

  const rppsName = doctor.name.replace(/_certificat_medecin$/, "_certificat_rpps");
  const selector = `input[name="${CSS.escape(rppsName)}"]`;
  const scope = doctor.form || document;
  if (!scope.querySelector(selector)) return;

  const version = rppsSuggestionVersion;
  rppsSuggestionTimer = setTimeout(async () => {
    try {
      const suggestions = await browser.runtime.sendMessage({
        type: "SUGGEST_RPPS_DOCTORS",
        query
      });

      if (version !== rppsSuggestionVersion || !doctor.isConnected) return;
      if (!Array.isArray(suggestions) || !suggestions.length) return;

      const list = document.createElement("div");
      list.setAttribute("role", "group");
      list.setAttribute("aria-label", "Suggestions de médecins");
      list.style.cssText = "background:#fff;border:1px solid #bbb;padding:4px;";

      for (const { label, rpps } of suggestions) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = `${label} — RPPS ${rpps}`;
        button.style.cssText = "display:block;width:100%;text-align:left;";
        button.addEventListener("click", () => {
          closeRppsSuggestions();

          const field = scope.querySelector(selector);
          if (!field || field.disabled || field.readOnly || !doctor.isConnected) return;

          setCertificateField(doctor, label);

          // Le formulaire peut recréer le champ après le changement du médecin.
          const currentField = scope.querySelector(selector);
          if (currentField && !currentField.disabled && !currentField.readOnly) {
            setCertificateField(currentField, rpps);
          }
        });
        list.append(button);
      }

      rppsSuggestionList = list;
      doctor.after(list);
    } catch (error) {
      if (version === rppsSuggestionVersion) {
        console.warn("Autocomplétion RPPS indisponible :", error.message);
      }
    }
  }, 400);
});

document.addEventListener("pointerdown", (event) => {
  if (rppsSuggestionList?.contains(event.target) ||
      event.target instanceof Element && event.target.matches(RPPS_DOCTOR_SELECTOR)) return;
  closeRppsSuggestions();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeRppsSuggestions();
});
