' Use the currently unlocked owner profile, never the profile editor grant.
function isOwner() as boolean
    return m.profile <> invalid and m.profile.admin = true and m.profile.maturity = "all"
end function

sub activityRequest(action as string)
    if not isOwner() then return
    body = {profile:m.profile.id,key:m.key}
    if action = "stop" then body.id = m.activity.streams[m.activityCursor-2].id
    request("admin/"+action,body)
end sub

function dataSize(bytes as float) as string
    if bytes < 1048576 then return int(bytes/1024).toStr()+" KB"
    if bytes < 1073741824 then return int(bytes/1048576).toStr()+" MB"
    return (int(bytes/107374182.4)/10).toStr()+" GB"
end function

function scanWarning(data as object) as string
    if data.scanWarnings = invalid or data.scanWarnings = 0 then return ""
    if data.scanWarnings = 1 then return "1 media path unavailable"
    return data.scanWarnings.toStr()+" media paths unavailable"
end function

sub showActivity()
    data = m.activity
    labels = ["Refresh","Scan library"]
    if data.scanning = true then labels[1] = "Scanning library…"
    for each stream in data.streams
        label = stream.title + "    ·    " + stream.profile + " on " + stream.device
        if stream.kind = "download" then label = "Download    ·    " + label
        labels.push(label)
    end for
    stats = []
    warning = scanWarning(data)
    if warning <> "" then labels[1] += "    ·    "+warning
    if data.analyzing = true and data.scanning <> true then labels[1] += "    ·    Analyzing media…"
    if data.videoCount <> invalid then stats.push(data.videoCount.toStr()+" videos")
    if data.cpu <> invalid then stats.push("CPU "+int(data.cpu).toStr()+"%")
    if data.used <> invalid and data.total <> invalid then stats.push("RAM "+dataSize(data.used)+" / "+dataSize(data.total))
    if data.sent <> invalid then stats.push(dataSize(data.sent)+" sent")
    if data.buildVersion <> invalid then stats.push("v"+data.buildVersion)
    m.activitySummary = stats.join("  ·  ")
    rows("Server activity    ·    "+data.streams.count().toStr()+" active",labels,"activity")
    if m.activityCursor >= labels.count() then m.activityCursor = 0
    m.list.jumpToItem = m.activityCursor
    activityHighlight()
end sub

sub activityHighlight()
    i = m.list.itemFocused-2
    if i < 0 or i >= m.activity.streams.count()
        m.status.text = m.activitySummary
        return
    end if
    stream = m.activity.streams[i]
    method = stream.method
    if method = invalid or method = ""
        if stream.converted then method = "Converted" else method = "Direct play"
    end if
    if stream.reason <> invalid and stream.reason <> "" then method += "    ·    " + stream.reason
    m.status.text = int(stream.progress*100).toStr()+"%    ·    "+method+"    ·    OK for stop options"
end sub

sub activityChoice(i as integer)
    if m.stage = "stopStream"
        if i = 1 then activityRequest("stop") else showActivity()
        return
    end if
    m.activityCursor = i
    if i = 0 or (i = 1 and m.activity.scanning = true)
        activityRequest("status")
    else if i = 1
        activityRequest("scan")
    else
        stream = m.activity.streams[i-2]
        action = "Stop playback"
        if stream.kind = "download" then action = "Stop download"
        rows(action+" on "+stream.device+"?",["Cancel",action],"stopStream")
        m.status.text = stream.profile+"    ·    "+stream.title
    end if
end sub

function markerName(kind as string) as string
    return ucase(left(kind,1))+mid(kind,2)
end function

sub editMarkers(cursor = 1 as integer)
    if m.markerDraft = invalid
        m.markerDraft = {}
        for each part in m.stream.segments
            m.markerDraft[part.kind] = {kind:part.kind,start:part.start,end:part.end}
        end for
    end if
    beginPlaybackMenu("Skip markers")
    for each kind in ["intro","credits","recap"]
        label = markerName(kind)
        part = m.markerDraft[kind]
        if part <> invalid
            label += "    " + clockText(part.start) + " – "
            if part.end <> invalid then label += clockText(part.end) else label += "Set end"
        end if
        addOption(label,{kind:"markerEdit",name:kind})
    end for
    addOption("Save changes",{kind:"markerSave"})
    addOption("Discard changes",{kind:"markerDiscard"})
    showPlaybackMenu(cursor)
end sub

sub markerChoice(action as object)
    if not isOwner() or m.markerTask <> invalid then return
    if action.kind = "markers"
        editMarkers()
    else if action.kind = "markerEdit"
        kind = action.name
        beginPlaybackMenu(markerName(kind), "markers")
        point = snapshot()
        label = " at " + clockText(point.time)
        addOption("Set start"+label,{kind:"markerStart",name:kind,time:point.time})
        addOption("Set end"+label,{kind:"markerEnd",name:kind,time:point.time})
        if m.markerDraft[kind] <> invalid then addOption("Remove marker",{kind:"markerRemove",name:kind})
        showPlaybackMenu(1)
    else if action.kind = "markerSave"
        saveMarkers()
    else if action.kind = "markerDiscard"
        m.markerDraft = invalid
        openOptions()
    else if action.kind = "markerRemove"
        m.markerDraft.delete(action.name)
        editMarkers(4)
    else
        kind = action.name
        if not m.markerDraft.doesExist(kind) then m.markerDraft[kind] = {kind:kind,start:0}
        part = m.markerDraft[kind]
        if action.kind = "markerStart"
            part.start = action.time
            if kind = "credits" and part.end = invalid then part.end = m.stream.duration
        else
            part.end = action.time
        end if
        if part.end = invalid
            closeOptions()
            roomNotice("Start set. Return to Skip markers to set the end.")
        else
            editMarkers(4)
        end if
    end if
end sub

sub saveMarkers()
    segments = []
    for each kind in m.markerDraft
        part = m.markerDraft[kind]
        if part.end = invalid or part.end <= part.start or part.end > m.stream.duration
            roomNotice("Check the start and end of " + kind + ".")
            return
        end if
        for each other in segments
            if part.start < other.end and part.end > other.start
                roomNotice("Skip markers cannot overlap.")
                return
            end if
        end for
        segments.push(part)
    end for
    m.markerToken = m.stream.token
    m.markerTask = playbackRequest("admin/markers",{type:m.active.type,id:m.active.id,generation:m.profile.generation,segments:segments})
    m.markerTask.observeField("reply","markersSaved")
    m.markerTask.control = "RUN"
end sub

sub markersSaved()
    reply = m.markerTask.reply
    m.markerTask = invalid
    if not m.player.visible or m.stream = invalid or m.stream.token <> m.markerToken then return
    if not reply.ok
        roomNotice("Couldn’t save markers. Check the server and try again.")
        return
    end if
    m.stream.segments = reply.data.segments
    m.markerDraft = invalid
    m.nextAt = invalid
    m.skipped = {}
    if m.settings.visible and m.optionsHeading.text = "Skip markers" then closeOptions()
    roomNotice("Skip markers saved")
end sub
