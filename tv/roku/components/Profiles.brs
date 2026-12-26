' Management uses a separate, short-lived PIN grant. Never reuse a playback
' unlock here, or persist viewer drafts, PINs or management keys.
sub clearManagement()
    clearServerSettings()
    m.adminKey = ""
    m.managing = false
    m.managed = []
    m.viewerDraft = invalid
    m.deviceRows = []
    m.admin = invalid
end sub

sub profileChoices(names as object)
    clearManagement()
    for each p in m.profiles
        if p.admin = true and p.locked = true and p.manageDevices = true then m.admin = p
    end for
    if m.admin <> invalid then names.push("Manage profiles")
    names.push("Test remote or controller")
    names.push("Switch server")
    if m.receive then state = "On" else state = "Off"
    names.push("Receive playback from other devices    ·    "+state)
    names.push("Sign out of this server")
    rows("Who’s watching?", names, "profiles")
end sub

sub profileAction(i as integer)
    if m.admin <> invalid
        if i = 0
            keyboard("Enter the admin PIN","adminPin")
            return
        end if
        i -= 1
    end if
    if i = 0
        rows("Test remote or controller",["Press a button to see what the TV sends.","Back    ·    Return to profiles"],"buttonTest")
        m.top.setFocus(true)
        m.status.text = "Waiting for a button…"
    else if i = 1
        serverPicker()
    else if i = 2
        m.receiveCursor = m.list.itemFocused
        m.receive = not m.receive
        request("receive",{receive:m.receive})
    else
        request("logout", {})
    end if
end sub

sub manageRequest(route as string)
    request("profiles/"+route, invalid, "?profile="+m.admin.id.toStr()+"&key="+m.adminKey)
end sub

sub manageHome()
    clearServerSettings()
    m.viewerDraft = invalid
    m.deviceRows = []
    labels = []
    for each p in m.managed
        labels.push("Edit    ·    "+p.name)
    end for
    if m.canAdd then labels.push("Add profile")
    labels.push("Signed-in devices")
    if m.admin.standalone = true then labels.push("Scan library")
    m.settingsRow = labels.count()
    labels.push("Server settings")
    labels.push("Done")
    rows("Manage profiles",labels,"manage")
    m.status.text = ""
end sub

sub manageReply(route as string, data as dynamic)
    if route = "unlock"
        m.adminKey = data.key
        manageRequest("manage")
    else if route = "profiles/manage"
        m.managed = []
        for each p in data
            if p.role <> "admin" then m.managed.push(p)
        end for
        m.canAdd = data.count() < 6
        manageHome()
    else if route = "profiles/devices"
        m.deviceRows = data
        labels = []
        for each device in data
            if device.current
                labels.push(device.device+"    ·    This device")
            else
                age = int((createObject("roDateTime").asSeconds() - device.lastSeenMs/1000)/60)
                stamp = "Active recently"
                if age >= 5 then stamp = "Last used "+age.toStr()+" min ago"
                if age >= 60 then stamp = "Last used "+int(age/60).toStr()+" h ago"
                if age >= 1440 then stamp = "Last used "+int(age/1440).toStr()+" d ago"
                labels.push(device.device+"    ·    "+stamp)
            end if
        end for
        rows("Signed-in devices", labels,"devices")
        m.status.text = "Select another device to sign it out and stop its playback."
    else if route = "profiles/revoke"
        manageRequest("devices")
    else if route = "profiles/scan"
        manageHome()
        warning = scanWarning(data)
        if warning = "" then warning = "Library scan complete."
        m.status.text = warning
    else
        m.viewerDraft = invalid
        manageRequest("manage")
    end if
end sub

sub beginEdit(p as dynamic)
    m.colors = ["#E50914","#2E86DE","#F5B70A","#1ABC9C","#8E44AD","#E67E22"]
    m.colorNames = ["Red","Blue","Yellow","Green","Purple","Orange"]
    if p = invalid
        m.editId = invalid
        m.viewerDraft = {name:"",role:"user",maturity:"all",color:m.colors[m.profiles.count() mod 6],pin:"",download_mask:7,daily_limit:0,bedtime:"",wake_time:"07:00"}
    else
        m.editId = p.id
        m.viewerDraft = parseJson(formatJson(p))
        m.viewerDraft.delete("id")
    end if
    editRows(0)
end sub

function valueIndex(items as object,value as dynamic) as integer
    for i = 0 to items.count()-1
        if items[i] = value then return i
    end for
    return 0
end function

sub editRows(cursor as integer)
    p = m.viewerDraft
    heading = "Edit profile"
    if m.editId = invalid then heading = "Add profile"
    pin = "Set a four-digit PIN"
    if p.pin <> "" then pin = "Change PIN"
    limit = "Off"
    if p.daily_limit > 0 then limit = p.daily_limit.toStr()+" min"
    bed = p.bedtime
    if bed = "" then bed = "Off"
    ratings = {all:"All maturity ratings",teen:"Teens",kids:"Kids"}
    labels = ["Name    ·    "+p.name, "Color    ·    "+m.colorNames[valueIndex(m.colors,p.color)], "Maturity    ·    "+ratings[p.maturity]]
    labels.push(pin)
    labels.push("Viewing limit    ·    "+limit)
    labels.push("Bedtime    ·    "+bed)
    labels.push("Wake time    ·    "+p.wake_time)
    kinds = ["Movie","TV","Music"]
    for i = 0 to 2
        allowed = "Off"
        if (p.download_mask and (2 ^ i)) > 0 then allowed = "On"
        if p.maturity <> "all" then allowed = "Unavailable"
        labels.push(kinds[i]+" downloads    ·    "+allowed)
    end for
    labels.push("Save profile")
    if p.pin <> "" then labels.push("Remove PIN")
    rows(heading,labels,"editViewer")
    m.list.jumpToItem = cursor
    m.status.text = "OK to change    ·    Back to discard"
end sub

sub editorInput(value as string)
    if m.input = "adminPin"
        m.managing = true
        request("unlock",{profile:m.admin.id,pin:value,manage:true})
    else if m.input = "profileName"
        if value <> "" and len(value) <= 24
            m.viewerDraft.name = value
            editRows(0)
        else
            m.status.text = "Enter a name up to 24 characters."
        end if
    else if m.input = "viewerPin"
        if createObject("roRegex","^[0-9]{4}$","").isMatch(value)
            m.viewerDraft.pin = value
            editRows(3)
        else
            m.status.text = "Enter exactly four digits."
        end if
    end if
end sub

sub editField(i as integer)
    p = m.viewerDraft
    if i = 0
        keyboard("Profile name","profileName")
        return
    else if i = 1
        p.color = m.colors[(valueIndex(m.colors,p.color)+1) mod m.colors.count()]
    else if i = 2
        options = ["all","teen","kids"]
        p.maturity = options[(valueIndex(options,p.maturity)+1) mod options.count()]
    else if i = 3
        keyboard("Four-digit PIN","viewerPin")
        return
    else if i = 4
        options = [0,30,60,90,120,180]
        p.daily_limit = options[(valueIndex(options,p.daily_limit)+1) mod options.count()]
    else if i = 5
        options = ["","18:00","18:30","19:00","19:30","20:00","20:30","21:00","21:30","22:00","22:30","23:00","23:30"]
        p.bedtime = options[(valueIndex(options,p.bedtime)+1) mod options.count()]
    else if i = 6
        options = ["05:00","05:30","06:00","06:30","07:00","07:30","08:00","08:30","09:00","09:30","10:00"]
        p.wake_time = options[(valueIndex(options,p.wake_time)+1) mod options.count()]
    else if i >= 7 and i <= 9
        if p.maturity <> "all"
            m.status.text = "Downloads require an unrestricted maturity rating."
            return
        end if
        flag = int(2 ^ (i-7))
        if (p.download_mask and flag) > 0 then p.download_mask -= flag else p.download_mask += flag
    else if i = 10
        if p.name = ""
            m.status.text = "Enter a name before saving."
            m.list.jumpToItem = 0
            return
        end if
        body = {profile:m.admin.id,key:m.adminKey,input:p}
        if m.editId = invalid
            request("profiles/create",body)
        else
            body.target = m.editId
            request("profiles/update",body)
        end if
        return
    else if i = 11
        p.pin = ""
        i = 3
    end if
    editRows(i)
end sub

sub manageChoice(i as integer)
    if m.stage = "serverSettings"
        changeSetting(i)
    else if m.stage = "editViewer"
        editField(i)
    else if m.stage = "devices"
        if m.deviceRows[i].current then return
        m.signOutTarget = m.deviceRows[i]
        rows("Sign out "+m.signOutTarget.device+"?",["Cancel","Sign out and stop playback"],"revoke")
    else if m.stage = "revoke"
        if i = 1
            request("profiles/revoke",{profile:m.admin.id,key:m.adminKey,device:m.signOutTarget.id})
        else
            manageRequest("devices")
        end if
    else if i < m.managed.count()
        beginEdit(m.managed[i])
    else if i = m.settingsRow
        serverSettingsRequest()
    else
        i -= m.managed.count()
        if m.canAdd
            if i = 0
                beginEdit(invalid)
                return
            end if
            i -= 1
        end if
        if i = 0
            manageRequest("devices")
        else if i = 1 and m.admin.standalone = true
            request("profiles/scan",{profile:m.admin.id,key:m.adminKey})
        else
            finishManagement()
        end if
    end if
end sub

sub finishManagement()
    viewers()
    request("profiles")
end sub

function profileKey(key as string) as boolean
    if m.stage = "serverSettings"
        if key = "back"
            settingsBack()
        else if key = "left" or key = "right"
            i = m.list.itemFocused
            if i > 0 and i < m.preferenceRows.count() then changeSetting(i, key = "left")
        else
            return false
        end if
        return true
    end if
    if m.stage = "buttonTest"
        if key = "back"
            viewers()
        else
            m.heading.text = "Button received    ·    "+key
            m.status.text = "Try another button or press Back."
        end if
        return true
    end if
    if key <> "back" then return false
    if m.stage = "manage"
        finishManagement()
    else if m.stage = "devices" or m.stage = "editViewer"
        manageHome()
    else if m.stage = "revoke"
        manageRequest("devices")
    else
        return false
    end if
    return true
end function
