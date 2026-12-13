$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$projectRoot = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $projectRoot 'data'
$configPath = Join-Path $dataDir 'workspace-settings.json'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

$defaults = [ordered]@{
    schemaVersion = 2
    accessMode = 'restricted'
    workspaceRoot = $(if ($env:WORKSPACE_ROOT) { $env:WORKSPACE_ROOT } else { $projectRoot })
    allowedRoot = $(if ($env:WORKSPACE_ROOT) { $env:WORKSPACE_ROOT } else { $projectRoot })
    permissionMode = 'safe'
    maxReadLines = 100
    maxReadChars = 8000
}
try {
    if (Test-Path -LiteralPath $configPath) {
        $saved = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
        if ($saved.accessMode -in @('restricted','unrestricted')) { $defaults.accessMode = $saved.accessMode }
        if ($saved.allowedRoot) { $defaults.allowedRoot = [string]$saved.allowedRoot }
        if ($saved.workspaceRoot) { $defaults.workspaceRoot = [string]$saved.workspaceRoot }
        elseif ($saved.accessMode -eq 'restricted' -and $saved.allowedRoot) { $defaults.workspaceRoot = [string]$saved.allowedRoot }
        if ($saved.permissionMode -in @('safe','operator')) { $defaults.permissionMode = $saved.permissionMode }
        if ($saved.maxReadLines) { $defaults.maxReadLines = [int]$saved.maxReadLines }
        if ($saved.maxReadChars) { $defaults.maxReadChars = [int]$saved.maxReadChars }
    }
} catch {
    [System.Windows.Forms.MessageBox]::Show("Settings could not be read. Safe defaults will be used.`n`n$($_.Exception.Message)",'Workspace settings') | Out-Null
}

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Workspace Settings'
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.ClientSize = New-Object System.Drawing.Size(590, 460)
$form.Font = New-Object System.Drawing.Font('Segoe UI', 9)

$scope = New-Object System.Windows.Forms.GroupBox
$scope.Text = 'Where can the model work?'
$scope.Location = New-Object System.Drawing.Point(16, 14)
$scope.Size = New-Object System.Drawing.Size(558, 82)
$form.Controls.Add($scope)

$restricted = New-Object System.Windows.Forms.RadioButton
$restricted.Text = 'Selected folder only'
$restricted.Location = New-Object System.Drawing.Point(14, 23)
$restricted.AutoSize = $true
$scope.Controls.Add($restricted)
$unrestricted = New-Object System.Windows.Forms.RadioButton
$unrestricted.Text = 'Anywhere this Windows account can access'
$unrestricted.Location = New-Object System.Drawing.Point(14, 49)
$unrestricted.AutoSize = $true
$scope.Controls.Add($unrestricted)

$folderLabel = New-Object System.Windows.Forms.Label
$folderLabel.Text = 'Default workspace folder:'
$folderLabel.Location = New-Object System.Drawing.Point(20, 109)
$folderLabel.AutoSize = $true
$form.Controls.Add($folderLabel)
$folderBox = New-Object System.Windows.Forms.TextBox
$folderBox.Location = New-Object System.Drawing.Point(112, 105)
$folderBox.Size = New-Object System.Drawing.Size(355, 25)
$folderBox.Text = [string]$defaults.workspaceRoot
$form.Controls.Add($folderBox)
$browse = New-Object System.Windows.Forms.Button
$browse.Text = 'Browse…'
$browse.Location = New-Object System.Drawing.Point(476, 103)
$browse.Size = New-Object System.Drawing.Size(98, 28)
$form.Controls.Add($browse)

$permission = New-Object System.Windows.Forms.GroupBox
$permission.Text = 'What can the model do?'
$permission.Location = New-Object System.Drawing.Point(16, 145)
$permission.Size = New-Object System.Drawing.Size(558, 82)
$form.Controls.Add($permission)
$safe = New-Object System.Windows.Forms.RadioButton
$safe.Text = 'Safe — read and search only'
$safe.Location = New-Object System.Drawing.Point(14, 24)
$safe.AutoSize = $true
$permission.Controls.Add($safe)
$operator = New-Object System.Windows.Forms.RadioButton
$operator.Text = 'Operator — create, edit, move, rename and delete files'
$operator.Location = New-Object System.Drawing.Point(14, 49)
$operator.AutoSize = $true
$permission.Controls.Add($operator)

$readLabel = New-Object System.Windows.Forms.Label
$readLabel.Text = 'Maximum lines returned by one read:'
$readLabel.Location = New-Object System.Drawing.Point(20, 244)
$readLabel.AutoSize = $true
$form.Controls.Add($readLabel)
$readValue = New-Object System.Windows.Forms.Label
$readValue.Location = New-Object System.Drawing.Point(495, 244)
$readValue.Size = New-Object System.Drawing.Size(75, 20)
$readValue.TextAlign = 'MiddleRight'
$form.Controls.Add($readValue)
$readSlider = New-Object System.Windows.Forms.TrackBar
$readSlider.Location = New-Object System.Drawing.Point(18, 266)
$readSlider.Size = New-Object System.Drawing.Size(550, 42)
$readSlider.Minimum = 100
$readSlider.Maximum = 2000
$readSlider.TickFrequency = 100
$readSlider.SmallChange = 50
$readSlider.LargeChange = 100
$readSlider.Value = [Math]::Max(100, [Math]::Min(2000, [int]$defaults.maxReadLines))
$readSlider.Add_ValueChanged({ $readValue.Text = $readSlider.Value.ToString() })
$form.Controls.Add($readSlider)
$readValue.Text = $readSlider.Value.ToString()

$help = New-Object System.Windows.Forms.Label
$help.Text = 'Changes are saved to the local data folder and picked up by the running MCP. Larger reads may use more model context.'
$help.Location = New-Object System.Drawing.Point(22, 323)
$help.Size = New-Object System.Drawing.Size(540, 42)
$help.ForeColor = [System.Drawing.Color]::DimGray
$form.Controls.Add($help)

$save = New-Object System.Windows.Forms.Button
$save.Text = 'Save settings'
$save.Location = New-Object System.Drawing.Point(350, 398)
$save.Size = New-Object System.Drawing.Size(110, 38)
$form.Controls.Add($save)
$close = New-Object System.Windows.Forms.Button
$close.Text = 'Close'
$close.Location = New-Object System.Drawing.Point(470, 398)
$close.Size = New-Object System.Drawing.Size(104, 38)
$form.Controls.Add($close)
$close.Add_Click({ $form.Close() })

if ($defaults.accessMode -eq 'unrestricted') { $unrestricted.Checked = $true } else { $restricted.Checked = $true }
if ($defaults.permissionMode -eq 'operator') { $operator.Checked = $true } else { $safe.Checked = $true }
$updateFolderControls = {
    $folderLabel.Enabled = $restricted.Checked
    $folderBox.Enabled = $restricted.Checked
    $browse.Enabled = $restricted.Checked
}
$restricted.Add_CheckedChanged($updateFolderControls)
$unrestricted.Add_CheckedChanged($updateFolderControls)
& $updateFolderControls

$browse.Add_Click({
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = 'Choose the folder used for relative workspace paths.'
    $dialog.ShowNewFolderButton = $false
    if (Test-Path -LiteralPath $folderBox.Text -PathType Container) { $dialog.SelectedPath = $folderBox.Text }
    if ($dialog.ShowDialog($form) -eq [System.Windows.Forms.DialogResult]::OK) { $folderBox.Text = $dialog.SelectedPath }
    $dialog.Dispose()
})

$save.Add_Click({
    $access = if ($unrestricted.Checked) { 'unrestricted' } else { 'restricted' }
    $permissionMode = if ($operator.Checked) { 'operator' } else { 'safe' }
    $root = $folderBox.Text.Trim()
    if (-not (Test-Path -LiteralPath $root -PathType Container)) {
        [System.Windows.Forms.MessageBox]::Show('Choose an existing workspace folder using Browse.','Folder required') | Out-Null
        return
    }
    $root = (Resolve-Path -LiteralPath $root).Path
    if ($access -eq 'unrestricted' -and $permissionMode -eq 'operator') {
        $answer = [System.Windows.Forms.MessageBox]::Show('This gives the model file-management access to anything your Windows account can access. Continue?','Confirm access',[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Warning)
        if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) { return }
    }
    $settings = [ordered]@{
        schemaVersion = 2
        accessMode = $access
        workspaceRoot = $root
        allowedRoot = if ($access -eq 'restricted') { $root } else { $null }
        permissionMode = $permissionMode
        maxReadLines = $readSlider.Value
        maxReadChars = [int]$defaults.maxReadChars
    }
    try {
        $temp = "$configPath.tmp"
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($temp, (($settings | ConvertTo-Json -Depth 4) + [Environment]::NewLine), $utf8)
        Move-Item -LiteralPath $temp -Destination $configPath -Force
        [System.Windows.Forms.MessageBox]::Show('Workspace settings saved. The MCP will reload them automatically.','Settings saved') | Out-Null
    } catch {
        [System.Windows.Forms.MessageBox]::Show("Could not save settings.`n`n$($_.Exception.Message)",'Save failed') | Out-Null
    }
})

[void]$form.ShowDialog()
$form.Dispose()
