' The management PIN unlocks a short-lived snapshot. Only Save changes sends
' edits, together with the exact values the owner originally saw.
sub clearServerSettings()
    m.serverDraft = invalid
    m.serverSnapshot = invalid
    m.preferenceRows = invalid
end sub

sub serverSettingsRequest(save = false as boolean)
    if not m.managing or m.admin = invalid or m.adminKey = "" then return
    body = {profile:m.admin.id,key:m.adminKey}
    if save
        body.expected = m.serverSnapshot
        body.settings = m.serverDraft
    end if
    request("admin/settings",body)
    if save then m.status.text = "Saving changes…"
end sub

sub settingsBack()
    manageHome()
    m.list.jumpToItem = m.settingsRow
end sub

sub serverSettingsFailed(r as object)
    if r.status = 403
        viewers()
        m.status.text = "Enter the admin PIN again to manage this server."
    else if r.status = 409
        settingsBack()
        m.status.text = "Settings changed elsewhere. Reopen Server settings to try again."
    else if r.status = 404
        settingsBack()
        m.status.text = "Update the server to manage its settings from this TV."
    else
        m.status.text = "Could not reach server settings. Check the connection and try again."
        if r.message <> invalid and r.message <> "" then m.status.text = r.message
    end if
end sub

function validPreferences(data as dynamic) as boolean
    if type(data) <> "roAssociativeArray" then return false
    p = data.settings
    if type(p) <> "roAssociativeArray" or type(data.locked) <> "roArray" then return false
    if getInterface(p.name,"ifString") = invalid or getInterface(p.askAfter,"ifInt") = invalid then return false
    if p.askAfter <> 0 and (p.askAfter < 2 or p.askAfter > 5) then return false
    locks = {}
    for each field in data.locked
        if getInterface(field,"ifString") = invalid then return false
        locks[field] = true
    end for
    for each row in m.preferenceRows
        if row.key <> "askAfter" and row.key <> "name" and getInterface(p[row.key],"ifBoolean") = invalid then return false
        row.locked = locks.doesExist(row.key)
    end for
    return true
end function

sub serverSettingsReply(data as dynamic)
    m.preferenceRows = [
        {key:"name",label:"Server name",hint:"Leave blank to use the default name."}
        {key:"discovery",label:"Nearby discovery",hint:"Show this server to devices on the local network."}
        {key:"autoScan",label:"Scan library automatically",hint:"Look for changes in media folders."}
        {key:"detectIntros",label:"Detect intros",hint:"Find recurring opening sequences."}
        {key:"skipIntro",label:"Skip intros by default",hint:"Profiles can choose their own preference."}
        {key:"askAfter",label:"Ask if still watching",hint:"Choose how many episodes play before asking."}
        {key:"downloads",label:"Server downloads",hint:"Allow downloads from the configured source and subtitle searches."}
        {key:"approvals",label:"Download requests",hint:"Let viewers request downloads for approval."}
        {key:"paused",label:"Pause automatic downloads",hint:"Pause new automatic downloads."}
        {key:"prepareNext",label:"Prepare next episodes",hint:"Prepare missing episodes for continuous playback."}
    ]
    if not validPreferences(data)
        settingsBack()
        m.status.text = "This server returned unsupported settings."
        return
    end if
    if m.stage = "serverSettings"
        if data.settings.name <> m.serverSnapshot.name then m.serverName = data.settings.name
        settingsBack()
        m.status.text = "Server settings saved."
        return
    end if
    m.serverSnapshot = data.settings
    m.serverDraft = parseJson(formatJson(data.settings))
    settingsRows(0)
end sub

sub settingsRows(cursor as integer)
    labels = []
    for each row in m.preferenceRows
        v = m.serverDraft[row.key]
        if row.key = "name"
            value = v
            if value = "" then value = "Default"
        else if row.key = "askAfter"
            if v = 0 then value = "Off" else value = v.toStr()+" episodes"
        else if v
            value = "On"
        else
            value = "Off"
        end if
        label = row.label + "    ·    " + value
        if row.locked then label += "    ·    Set on host"
        labels.push(label)
    end for
    labels.push("Save changes")
    rows("Server settings",labels,"serverSettings")
    m.list.jumpToItem = cursor
    serverSettingHint()
end sub

sub serverSettingHint()
    i = m.list.itemFocused
    if i < 0 or i >= m.preferenceRows.count()
        m.status.text = "OK to save    ·    Back to discard"
    else if m.preferenceRows[i].locked
        m.status.text = "This setting is managed on the host."
    else
        m.status.text = m.preferenceRows[i].hint+"    ·    OK to change"
    end if
end sub

sub editServerName(value as string)
    if m.stage <> "serverSettings" or m.preferenceRows[0].locked then return
    if len(value) > 64
        m.status.text = "Enter a name up to 64 characters."
        return
    end if
    m.serverDraft.name = value
    settingsRows(0)
end sub

sub changeSetting(i as integer, previous = false as boolean)
    if i = m.preferenceRows.count()
        for each row in m.preferenceRows
            if m.serverDraft[row.key] <> m.serverSnapshot[row.key]
                serverSettingsRequest(true)
                return
            end if
        end for
        settingsBack()
        return
    end if
    row = m.preferenceRows[i]
    if row.locked
        serverSettingHint()
        return
    end if
    if row.key = "name"
        keyboard("Server name (blank for default)","serverName")
        return
    else if row.key = "askAfter"
        choices = [0,2,3,4,5]
        if previous then stepBy = choices.count()-1 else stepBy = 1
        m.serverDraft[row.key] = choices[(valueIndex(choices,m.serverDraft[row.key])+stepBy) mod choices.count()]
    else
        m.serverDraft[row.key] = not m.serverDraft[row.key]
    end if
    settingsRows(i)
end sub
