document.addEventListener("DOMContentLoaded", function () {
  // Get elements
  const statusBox = document.getElementById("statusBox");
  const toggleBtn = document.getElementById("toggleBtn");
  const optionsBtn = document.getElementById("optionsBtn");
  const configSummary = document.getElementById("configSummary");
  const scheduleTimeInput = document.getElementById("scheduleTime");
  const setScheduleBtn = document.getElementById("setScheduleBtn");
  const clearScheduleBtn = document.getElementById("clearScheduleBtn");
  const scheduleStatus = document.getElementById("scheduleStatus");

  // Set min date-time to now
  const now = new Date();
  const localISOString = new Date(
    now.getTime() - now.getTimezoneOffset() * 60000
  )
    .toISOString()
    .slice(0, 16);
  scheduleTimeInput.min = localISOString;

  // Load current state
  chrome.storage.sync.get(
    ["enabled", "trainConfigurations", "scheduledTime"],
    function (data) {
      const enabled = data.enabled || false;
      const trainConfigs = data.trainConfigurations || [];
      const scheduledTime = data.scheduledTime || null;

      // Update UI
      updateStatusUI(enabled, scheduledTime);
      updateConfigSummary(trainConfigs);
      updateScheduleUI(scheduledTime);
    }
  );

  // Toggle button click
  toggleBtn.addEventListener("click", function () {
    chrome.storage.sync.get("enabled", function (data) {
      const newState = !data.enabled;

      chrome.storage.sync.set({ enabled: newState }, function () {
        chrome.storage.sync.get("scheduledTime", function (timeData) {
          updateStatusUI(newState, timeData.scheduledTime);
        });
      });
    });
  });

  // Options button click
  optionsBtn.addEventListener("click", function () {
    chrome.runtime.openOptionsPage();
  });

  // Set schedule button click
  setScheduleBtn.addEventListener("click", function () {
    const timeValue = scheduleTimeInput.value;

    if (!timeValue) {
      scheduleStatus.textContent = "Please select a valid date and time.";
      return;
    }

    const scheduledTime = new Date(timeValue).toISOString();

    chrome.storage.sync.set({ scheduledTime: scheduledTime }, function () {
      chrome.storage.sync.get("enabled", function (data) {
        updateStatusUI(data.enabled, scheduledTime);
        updateScheduleUI(scheduledTime);
        scheduleStatus.textContent = "Schedule set successfully!";
      });
    });
  });

  // Clear schedule button click
  clearScheduleBtn.addEventListener("click", function () {
    chrome.storage.sync.set({ scheduledTime: null }, function () {
      chrome.storage.sync.get("enabled", function (data) {
        updateStatusUI(data.enabled, null);
        updateScheduleUI(null);
        scheduleStatus.textContent = "Schedule cleared.";
      });
    });
  });

  // Update UI based on enabled state and scheduled time
  function updateStatusUI(enabled, scheduledTime) {
    if (enabled) {
      if (scheduledTime) {
        const scheduleDate = new Date(scheduledTime);
        const now = new Date();

        if (scheduleDate > now) {
          // Scheduled for the future
          statusBox.textContent = `Extension active, scheduled for ${scheduleDate.toLocaleString()}`;
          statusBox.className = "status scheduled";
        } else {
          // Schedule time passed, extension is active
          statusBox.textContent = "Extension is active";
          statusBox.className = "status active";
        }
      } else {
        // No schedule, just active
        statusBox.textContent = "Extension is active";
        statusBox.className = "status active";
      }
      toggleBtn.textContent = "Disable Extension";
    } else {
      statusBox.textContent = "Extension is inactive";
      statusBox.className = "status inactive";
      toggleBtn.textContent = "Enable Extension";
    }
  }

  // Update schedule UI
  function updateScheduleUI(scheduledTime) {
    if (scheduledTime) {
      // Convert UTC ISO string to local date-time input format
      const date = new Date(scheduledTime);
      const localDateString = new Date(
        date.getTime() - date.getTimezoneOffset() * 60000
      )
        .toISOString()
        .slice(0, 16);
      scheduleTimeInput.value = localDateString;

      scheduleStatus.textContent = `Scheduled for: ${date.toLocaleString()}`;
    } else {
      scheduleTimeInput.value = "";
      scheduleStatus.textContent =
        "No schedule set. Extension will work immediately when enabled.";
    }
  }

  // Display configuration summary
  function updateConfigSummary(trainConfigs) {
    if (!trainConfigs || trainConfigs.length === 0) {
      configSummary.innerHTML =
        "<p>No trains configured. Please add configurations in Settings.</p>";
      return;
    }

    let html = "";
    trainConfigs.forEach((config, index) => {
      html += `<p><strong>${index + 1}. ${config.trainName}</strong><br>`;
      html += `Class: ${config.seatClass}, Seats: ${config.seatCount}</p>`;
    });

    configSummary.innerHTML = html;
  }
});
