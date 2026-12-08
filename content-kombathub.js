function fillKombatHubRegistration(data) {
    const form = document.querySelector("#registrationForm");

    if (!form?.getClientRects().length) {
        return {
            ok: false,
            error: "Connecte-toi à KombatHub et ouvre le formulaire de l’événement."
        };
    }

    const fields = {
        regNom: data.lastName,
        regPrenom: data.firstName,
        regLicense: data.licenseNumber,
        regClub: "Ring Athlétique Petit Bard",
        regDiscipline: "Boxe Amateur",
        regGender: "Masculin"
    };

    const skipped = [];

    for (const [id, rawValue] of Object.entries(fields)) {
        const field = form.querySelector(`#${id}`);
        const value = String(rawValue ?? "").trim();

        if (!field || field.disabled || !value) {
            skipped.push(id);
            continue;
        }

        if (
            field instanceof HTMLSelectElement &&
            !Array.from(field.options).some(option => option.value === value)
        ) {
            skipped.push(id);
            continue;
        }

        field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.dispatchEvent(new Event("change", { bubbles: true }));
    }

    return { ok: true, skipped };
}


browser.runtime.onMessage.addListener((message) => {
    if (message?.type !== "FILL_KOMBATHUB_REGISTRATION") return;

    const registration = message.registration;
    if (!registration) {
        return Promise.resolve({ ok: false, error: "Aucune inscription reçue." });
    }

    return Promise.resolve({
        ...fillKombatHubRegistration(registration),
        firstName: registration.firstName,
        lastName: registration.lastName
    });
});