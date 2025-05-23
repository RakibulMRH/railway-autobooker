document.addEventListener("DOMContentLoaded", function () {
  const form = document.getElementById("configForm");
  const configList = document.getElementById("configList");
  const noConfigsMessage = document.getElementById("noConfigsMessage");
  const cancelBtn = document.getElementById("cancelBtn");
  const editIndex = document.getElementById("editIndex");

  // Load existing configurations
  loadConfigurations();

  // Form submit handler (add or edit)
  form.addEventListener("submit", function (e) {
    e.preventDefault();

    // Get form values
    const trainName = document.getElementById("trainName").value.trim();
    const seatClass = document.getElementById("seatClass").value.trim();
    const seatCount = parseInt(document.getElementById("seatCount").value, 10);
    const avoidEdgeSeats = parseInt(
      document.getElementById("avoidEdgeSeats").value,
      10
    );

    // Get current configurations
    chrome.storage.sync.get("trainConfigurations", function (data) {
      const configs = data.trainConfigurations || [];
      const idx = parseInt(editIndex.value, 10);

      if (idx >= 0) {
        // Edit mode: update existing configuration
        configs[idx] = { trainName, seatClass, seatCount, avoidEdgeSeats };
      } else {
        // Add mode: add new configuration
        configs.push({ trainName, seatClass, seatCount, avoidEdgeSeats });
      }

      // Save the updated configurations
      chrome.storage.sync.set({ trainConfigurations: configs }, function () {
        // Reset form
        form.reset();
        document.getElementById("seatCount").value = "3";
        document.getElementById("avoidEdgeSeats").value = "8";
        editIndex.value = "-1";
        cancelBtn.style.display = "none";
        document.getElementById("saveBtn").textContent = "Add Configuration";

        // Refresh the list
        loadConfigurations();
      });
    });
  });

  // Cancel edit button
  cancelBtn.addEventListener("click", function () {
    form.reset();
    document.getElementById("seatCount").value = "3";
    document.getElementById("avoidEdgeSeats").value = "8";
    editIndex.value = "-1";
    cancelBtn.style.display = "none";
    document.getElementById("saveBtn").textContent = "Add Configuration";
  });

  // Load and display configurations
  function loadConfigurations() {
    chrome.storage.sync.get("trainConfigurations", function (data) {
      const configs = data.trainConfigurations || [];

      if (configs.length === 0) {
        noConfigsMessage.style.display = "block";
        configList.innerHTML = "";
        return;
      }

      noConfigsMessage.style.display = "none";
      configList.innerHTML = "";

      configs.forEach((config, index) => {
        const row = document.createElement("tr");

        row.innerHTML = `
            <td>${config.trainName}</td>
            <td>${config.seatClass}</td>
            <td>${config.seatCount}</td>
            <td>${config.avoidEdgeSeats}</td>
            <td class="actions">
              <button class="btn-edit" data-index="${index}">Edit</button>
              <button class="btn-delete" data-index="${index}">Delete</button>
            </td>
          `;

        configList.appendChild(row);
      });

      // Add event listeners for edit and delete buttons
      document.querySelectorAll(".btn-edit").forEach((btn) => {
        btn.addEventListener("click", function () {
          const idx = this.dataset.index;
          editConfiguration(idx);
        });
      });

      document.querySelectorAll(".btn-delete").forEach((btn) => {
        btn.addEventListener("click", function () {
          const idx = this.dataset.index;
          deleteConfiguration(idx);
        });
      });
    });
  }

  // Edit a configuration
  function editConfiguration(index) {
    chrome.storage.sync.get("trainConfigurations", function (data) {
      const configs = data.trainConfigurations || [];
      const config = configs[index];

      if (config) {
        document.getElementById("trainName").value = config.trainName;
        document.getElementById("seatClass").value = config.seatClass;
        document.getElementById("seatCount").value = config.seatCount;
        document.getElementById("avoidEdgeSeats").value =
          config.avoidEdgeSeats || 8;

        editIndex.value = index;
        document.getElementById("saveBtn").textContent = "Update Configuration";
        cancelBtn.style.display = "inline-block";
      }
    });
  }

  // Delete a configuration
  function deleteConfiguration(index) {
    if (confirm("Are you sure you want to delete this configuration?")) {
      chrome.storage.sync.get("trainConfigurations", function (data) {
        const configs = data.trainConfigurations || [];

        // Remove the configuration at the specified index
        configs.splice(index, 1);

        // Save the updated configurations
        chrome.storage.sync.set({ trainConfigurations: configs }, function () {
          loadConfigurations();

          // If we were editing this configuration, reset the form
          if (parseInt(editIndex.value, 10) === parseInt(index, 10)) {
            form.reset();
            document.getElementById("seatCount").value = "3";
            document.getElementById("avoidEdgeSeats").value = "8";
            editIndex.value = "-1";
            cancelBtn.style.display = "none";
            document.getElementById("saveBtn").textContent =
              "Add Configuration";
          }
        });
      });
    }
  }
});
